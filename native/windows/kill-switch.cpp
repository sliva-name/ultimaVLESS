// Static block, with separate dynamic sessions for bootstrap DNS and split routing.
// The block survives the UI, this program and Xray, but not a BFE restart.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <iphlpapi.h>
#include <objbase.h>
#include <winternl.h>
#include <initguid.h>
#include <fwpmu.h>
#include <shellapi.h>
#include <sddl.h>
#include <windns.h>
#include <winhttp.h>
#include <array>
#include <cstdio>
#include <filesystem>
#include <memory>
#include <string>
#include <vector>

namespace {
constexpr GUID sublayer = {0xd8c11a67, 0x393e, 0x415b, {0xb7,0x95,0x6a,0xe6,0xc0,0x49,0x3c,0x8c}};
wchar_t label[] = L"UltimaVLESS Kill Switch";
constexpr unsigned slots = 16;
constexpr unsigned dohSlot = 10;
// Outside the static slot range: only a dynamic session owns these keys.
constexpr unsigned splitTcp = 4 * slots;
constexpr unsigned splitUdp = splitTcp + 1;
struct Layer {
    GUID key;
    unsigned index;
    bool ipv6;
    bool inbound;
};
const Layer layers[] = {
    {FWPM_LAYER_ALE_AUTH_CONNECT_V4, 0, false, false},
    {FWPM_LAYER_ALE_AUTH_CONNECT_V6, 1, true, false},
    {FWPM_LAYER_ALE_AUTH_RECV_ACCEPT_V4, 2, false, true},
    {FWPM_LAYER_ALE_AUTH_RECV_ACCEPT_V6, 3, true, true},
};

void check(DWORD error) { if (error != ERROR_SUCCESS) throw error; }
void require(bool ok) { if (!ok) throw DWORD(ERROR_INVALID_DATA); }
void win(BOOL ok) { if (!ok) throw GetLastError(); }

struct Engine {
    HANDLE handle = nullptr;
    explicit Engine(bool dynamic = false) {
        FWPM_SESSION0 session{};
        session.txnWaitTimeoutInMSec = 4000;
        if (dynamic) session.flags = FWPM_SESSION_FLAG_DYNAMIC;
        check(FwpmEngineOpen0(nullptr, RPC_C_AUTHN_WINNT, nullptr, &session, &handle));
    }
    ~Engine() { FwpmEngineClose0(handle); } // Also aborts an unfinished transaction.
};

std::wstring executable() {
    wchar_t path[32768];
    const auto count = GetModuleFileNameW(nullptr, path, ARRAYSIZE(path));
    require(count > 0 && count < ARRAYSIZE(path));
    return path;
}

struct AppId {
    FWP_BYTE_BLOB* id = nullptr;
    explicit AppId(const std::wstring& path) {
        check(FwpmGetAppIdFromFileName0(path.c_str(), &id));
    }
    ~AppId() { FwpmFreeMemory0(reinterpret_cast<void**>(&id)); }
};

struct Address {
    bool ipv6;
    IN_ADDR v4{};
    FWP_BYTE_ARRAY16 v6{};
    explicit Address(const wchar_t* text) {
        ipv6 = InetPtonW(AF_INET, text, &v4) != 1;
        if (ipv6) require(InetPtonW(AF_INET6, text, &v6) == 1);
    }
};

GUID filterKey(const Layer& layer, unsigned slot) {
    auto key = sublayer;
    key.Data1 += 1 + layer.index * slots + slot;
    return key;
}

using Condition = FWPM_FILTER_CONDITION0;
Condition number(GUID field, FWP_DATA_TYPE type, UINT32 value) {
    Condition c{};
    c.fieldKey = field;
    c.conditionValue.type = type;
    if (type == FWP_UINT8) c.conditionValue.uint8 = static_cast<UINT8>(value);
    else if (type == FWP_UINT16) c.conditionValue.uint16 = static_cast<UINT16>(value);
    else c.conditionValue.uint32 = value;
    return c;
}
Condition protocol(UINT8 n) { return number(FWPM_CONDITION_IP_PROTOCOL, FWP_UINT8, n); }
Condition remotePort(UINT16 n) { return number(FWPM_CONDITION_IP_REMOTE_PORT, FWP_UINT16, n); }
Condition localPort(UINT16 n) { return number(FWPM_CONDITION_IP_LOCAL_PORT, FWP_UINT16, n); }
Condition address(GUID field, Address& ip) {
    if (!ip.ipv6) return number(field, FWP_UINT32, ntohl(ip.v4.S_un.S_addr));
    Condition c{};
    c.fieldKey = field;
    c.conditionValue.type = FWP_BYTE_ARRAY16_TYPE;
    c.conditionValue.byteArray16 = &ip.v6;
    return c;
}

Condition appCondition(FWP_BYTE_BLOB* id) {
    require(id != nullptr);
    Condition c{};
    c.fieldKey = FWPM_CONDITION_ALE_APP_ID;
    c.conditionValue.type = FWP_BYTE_BLOB_TYPE;
    c.conditionValue.byteBlob = id;
    return c;
}

std::wstring dhcpHost() {
    wchar_t system[MAX_PATH];
    const UINT n = GetSystemDirectoryW(system, ARRAYSIZE(system));
    require(n && n < ARRAYSIZE(system));
    return (std::filesystem::path(system) / L"svchost.exe").wstring();
}

struct Rules {
    HANDLE engine;
    Layer layer;
    unsigned count = 0;
    void add(unsigned slot, std::vector<Condition> conditions) {
        // Slot zero is the default deny. Permits are soft so they cannot
        // override another provider's explicit block.
        require(slot < slots || (!layer.inbound && (slot == splitTcp || slot == splitUdp)));
        require((slot == 0) == conditions.empty());
        FWPM_FILTER0 filter{};
        filter.filterKey = filterKey(layer, slot);
        filter.displayData.name = label;
        filter.layerKey = layer.key;
        filter.subLayerKey = sublayer;
        filter.action.type = slot ? FWP_ACTION_PERMIT : FWP_ACTION_BLOCK;
        UINT64 weight = 1 + slot;
        filter.weight.type = FWP_UINT64;
        filter.weight.uint64 = &weight;
        filter.numFilterConditions = static_cast<UINT32>(conditions.size());
        filter.filterCondition = conditions.data();
        ++count;
        if (engine) check(FwpmFilterAdd0(engine, &filter, nullptr, nullptr));
    }
    void application(unsigned slot, FWP_BYTE_BLOB* id, Address& ip, UINT16 port, UINT8 proto) {
        require(id && ip.ipv6 == layer.ipv6 && port && !layer.inbound);
        add(slot, {appCondition(id), address(FWPM_CONDITION_IP_REMOTE_ADDRESS, ip), protocol(proto), remotePort(port)});
    }
    void split(FWP_BYTE_BLOB* id) {
        require(!layer.inbound);
        // FWP_ACTRL_MATCH_FILTER for Administrators. An unelevated process
        // using the same xray.exe path must not inherit the TUN permission.
        static_assert(FWP_ACTRL_MATCH_FILTER == 1);
        PSECURITY_DESCRIPTOR sd = nullptr;
        ULONG length = 0;
        win(ConvertStringSecurityDescriptorToSecurityDescriptorW(
            L"O:SYG:SYD:(A;;0x1;;;BA)", SDDL_REVISION_1, &sd, &length));
        std::unique_ptr<void, decltype(&LocalFree)> owner(sd, LocalFree);
        FWP_BYTE_BLOB blob{length, static_cast<UINT8*>(sd)};
        Condition user{};
        user.fieldKey = FWPM_CONDITION_ALE_USER_ID;
        user.conditionValue.type = FWP_SECURITY_DESCRIPTOR_TYPE;
        user.conditionValue.sd = &blob;
        add(splitTcp, {appCondition(id), user, protocol(IPPROTO_TCP)});
        add(splitUdp, {appCondition(id), user, protocol(IPPROTO_UDP)});
    }
    void neighbor(unsigned slot, UINT16 type, const wchar_t* network, UINT8 prefix) {
        FWP_V6_ADDR_AND_MASK range{};
        require(InetPtonW(AF_INET6, network, range.addr) == 1);
        range.prefixLength = prefix;
        Condition remote{};
        remote.fieldKey = FWPM_CONDITION_IP_REMOTE_ADDRESS;
        remote.conditionValue.type = FWP_V6_ADDR_MASK;
        remote.conditionValue.v6AddrMask = &range;
        add(slot, {protocol(IPPROTO_ICMPV6),
            number(FWPM_CONDITION_ICMP_TYPE, FWP_UINT16, type),
            number(FWPM_CONDITION_ICMP_CODE, FWP_UINT16, 0), remote});
    }
    void base(FWP_BYTE_BLOB* dhcp) {
        add(0, {});
        auto loopback = number(FWPM_CONDITION_FLAGS, FWP_UINT32, FWP_CONDITION_FLAG_IS_LOOPBACK);
        loopback.matchType = FWP_MATCH_FLAGS_ALL_SET;
        add(1, {loopback});
        // DHCP renewals may be unicast to a server outside the local subnet.
        add(2, {appCondition(dhcp), protocol(IPPROTO_UDP),
                localPort(layer.ipv6 ? 546 : 68), remotePort(layer.ipv6 ? 547 : 67)});
        if (!layer.ipv6) return;
        if (layer.inbound) {
            neighbor(4, 134, L"fe80::", 10); // Router advertisements
            neighbor(15, 135, L"::", 128); // Duplicate address detection
        } else {
            neighbor(3, 133, L"ff02::2", 128); // All routers
            neighbor(11, 135, L"ff02::1:ff00:0", 104);
            neighbor(12, 136, L"ff02::1", 128);
        }
        neighbor(5, 135, L"fe80::", 10);
        neighbor(6, 136, L"fe80::", 10);
    }
    void tunnel(UINT64 luid) {
        require(luid != 0);
        Condition nic{};
        nic.fieldKey = FWPM_CONDITION_IP_LOCAL_INTERFACE;
        nic.conditionValue.type = FWP_UINT64;
        nic.conditionValue.uint64 = &luid;
        Address local(layer.ipv6 ? L"fd7a:115c:a1e0::1" : L"172.19.0.1");
        add(7, {nic, address(FWPM_CONDITION_IP_LOCAL_ADDRESS, local)});
    }
};

UINT64 tunnelLuid() {
    // Match Xray's adapter, not an arbitrary NIC merely renamed to ultima0.
    const auto deadline = GetTickCount64() + 20000;
    do {
        NET_LUID luid{};
        MIB_IF_ROW2 row{};
        if (ConvertInterfaceAliasToLuid(L"ultima0", &luid) == NO_ERROR) {
            row.InterfaceLuid = luid;
            if (GetIfEntry2(&row) == NO_ERROR && row.OperStatus == IfOperStatusUp &&
                !row.InterfaceAndOperStatusFlags.HardwareInterface &&
                wcsstr(row.Description, L"Wintun") != nullptr) {
                MIB_UNICASTIPADDRESS_ROW addr{};
                InitializeUnicastIpAddressEntry(&addr);
                addr.InterfaceLuid = luid;
                addr.Address.Ipv4.sin_family = AF_INET;
                addr.Address.Ipv4.sin_addr = Address(L"172.19.0.1").v4;
                if (GetUnicastIpAddressEntry(&addr) == NO_ERROR) return luid.Value;
            }
        }
        Sleep(60);
    } while (GetTickCount64() < deadline);
    throw DWORD(ERROR_NOT_FOUND);
}

bool installed(HANDLE engine) {
    FWPM_SUBLAYER0* existing = nullptr;
    const auto status = FwpmSubLayerGetByKey0(engine, &sublayer, &existing);
    if (status == FWP_E_SUBLAYER_NOT_FOUND) return false;
    check(status);
    FwpmFreeMemory0(reinterpret_cast<void**>(&existing));
    return true;
}

void stage(HANDLE engine, bool release, FWP_BYTE_BLOB* app, Address* ip, UINT16 port, UINT64 luid) {
    if (installed(engine)) {
        for (auto layer : layers) {
            for (unsigned slot = 0; slot < slots; ++slot) {
                if (slot == dohSlot) continue; // Owned only by the dynamic DNS session.
                const auto key = filterKey(layer, slot);
                const auto result = FwpmFilterDeleteByKey0(engine, &key);
                if (result != FWP_E_FILTER_NOT_FOUND) check(result);
            }
        }
        if (release) check(FwpmSubLayerDeleteByKey0(engine, &sublayer));
    } else if (!release) {
        FWPM_SUBLAYER0 sub{};
        sub.subLayerKey = sublayer;
        sub.displayData.name = label;
        sub.weight = 0xffff;
        check(FwpmSubLayerAdd0(engine, &sub, nullptr));
    }
    if (!release) {
        AppId dhcp(dhcpHost());
        for (auto layer : layers) {
            Rules rules{engine, layer};
            rules.base(dhcp.id);
            if (luid) rules.tunnel(luid);
            if (ip && ip->ipv6 == layer.ipv6 && !layer.inbound) {
                rules.application(8, app, *ip, port, IPPROTO_TCP);
                rules.application(9, app, *ip, port, IPPROTO_UDP);
            }
        }
    }
}

bool hasFilter(HANDLE engine, Layer layer, unsigned slot) {
    const auto key = filterKey(layer, slot);
    FWPM_FILTER0* filter = nullptr;
    const auto result = FwpmFilterGetByKey0(engine, &key, &filter);
    if (result == FWP_E_FILTER_NOT_FOUND) return false;
    check(result);
    FwpmFreeMemory0(reinterpret_cast<void**>(&filter));
    return true;
}

void replace(bool release, Address* ip = nullptr, UINT16 port = 0, UINT64 luid = 0,
             ULONGLONG unlockUntil = 0) {
    std::unique_ptr<AppId> app;
    if (ip) app = std::make_unique<AppId>((std::filesystem::path(executable()).parent_path() / L"xray.exe").wstring());
    Engine session;
    // Inspect the temporary leases under the same write transaction as stage.
    // Wait outside the transaction for DNS and split sessions to close.
    const auto deadline = GetTickCount64() + 16000;
    for (;;) {
        check(FwpmTransactionBegin0(session.handle, 0));
        // Both address families of the split lease commit together.
        const bool busy = hasFilter(session.handle, layers[0], splitTcp) ||
                          hasFilter(session.handle, layers[0], dohSlot) ||
                          hasFilter(session.handle, layers[1], dohSlot);
        if (!busy) break;
        check(FwpmTransactionAbort0(session.handle));
        if (GetTickCount64() >= deadline) throw DWORD(ERROR_BUSY);
        Sleep(100);
    }
    stage(session.handle, release, app ? app->id : nullptr, ip, port, luid);
    // Expire delayed UAC approvals under the write lock, before commit.
    // A later lock therefore either wins or observes this transaction aborted.
    if (unlockUntil && GetTickCount64() >= unlockUntil) throw DWORD(ERROR_TIMEOUT);
    check(FwpmTransactionCommit0(session.handle));
}

using ProcessHandle = std::unique_ptr<void, decltype(&CloseHandle)>;
ProcessHandle processHandle(const wchar_t* text) {
    require(*text && wcslen(text) <= 10 && wcsspn(text, L"0123456789") == wcslen(text));
    const auto pid = _wcstoui64(text, nullptr, 10);
    require(pid > 0 && pid <= MAXDWORD);
    ProcessHandle handle(OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION,
                                     FALSE, static_cast<DWORD>(pid)), CloseHandle);
    win(handle != nullptr);
    return handle;
}

// The base block must survive a crash; the permission to enforce exceptions
// in Xray must not. Losing either process closes this dynamic WFP session.
void holdSplit(const wchar_t* clientPid, const wchar_t* corePid) {
    auto client = processHandle(clientPid);
    auto core = processHandle(corePid);
    const HANDLE processes[] = {client.get(), core.get()};
    wchar_t image[32768];
    DWORD size = ARRAYSIZE(image);
    win(QueryFullProcessImageNameW(core.get(), 0, image, &size));
    const auto path = std::filesystem::path(executable()).parent_path() / L"xray.exe";
    require(_wcsicmp(image, path.c_str()) == 0);
    AppId app(path.wstring());
    Engine lease(true);
    check(FwpmTransactionBegin0(lease.handle, 0));
    require(WaitForMultipleObjects(2, processes, FALSE, 0) == WAIT_TIMEOUT);
    for (auto layer : layers) {
        if (layer.inbound) continue;
        require(hasFilter(lease.handle, layer, 7)); // Only an attached TUN has this rule.
        Rules{lease.handle, layer}.split(app.id);
    }
    check(FwpmTransactionCommit0(lease.handle));
    require(puts("ready") >= 0 && fflush(stdout) == 0);
    const auto result = WaitForMultipleObjects(2, processes, FALSE, INFINITE);
    require(result == WAIT_OBJECT_0 || result == WAIT_OBJECT_0 + 1);
}

// CI on a Windows runner: ask the real BFE to validate every condition.
// No policy is ever committed. A failed check also aborts on handle close.
void validatePolicy() {
    Engine session(true);
    AppId app(executable());
    Address v4(L"203.0.113.1"), v6(L"2001:db8::1");
    const auto engine = session.handle;
    check(FwpmTransactionBegin0(engine, 0));
    require(!installed(engine));
    stage(engine, false, nullptr, nullptr, 0, 0);
    stage(engine, false, app.id, &v4, 443, 42);
    for (auto layer : layers) {
        if (layer.inbound) continue;
        Rules{engine, layer}.split(app.id);
        for (auto slot : {splitTcp, splitUdp}) {
            const auto key = filterKey(layer, slot);
            check(FwpmFilterDeleteByKey0(engine, &key));
        }
    }
    stage(engine, false, app.id, &v6, 443, 42);
    stage(engine, true, nullptr, nullptr, 0, 0);
    check(FwpmTransactionAbort0(engine));
    require(!installed(engine));
}

#include "endpoint-dns.h"

void requestUnlock() {
    const auto path = executable();
    const HRESULT init = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
    require(SUCCEEDED(init));
    struct Apartment { ~Apartment() { CoUninitialize(); } } apartment;
    SHELLEXECUTEINFOW info{sizeof(info)};
    info.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI;
    info.lpVerb = L"runas";
    info.lpFile = path.c_str();
    const auto expires = GetTickCount64() + 90000;
    const auto args = L"unlock " + std::to_wstring(expires);
    info.lpParameters = args.c_str();
    info.nShow = SW_HIDE;
    win(ShellExecuteExW(&info));
    std::unique_ptr<void, decltype(&CloseHandle)> process(info.hProcess, CloseHandle);
    require(process != nullptr);
    const auto now = GetTickCount64();
    const auto wait = WaitForSingleObject(process.get(),
        static_cast<DWORD>((expires > now ? expires - now : 0) + 5000));
    if (wait == WAIT_TIMEOUT) throw DWORD(ERROR_TIMEOUT);
    win(wait == WAIT_OBJECT_0);
    DWORD code = 1;
    win(GetExitCodeProcess(process.get(), &code));
    check(code);
}

void printBootId() {
    // SystemBootEnvironmentInformation starts with a GUID. No WFP access
    // is required. An unsupported information class leaves recovery intact.
    struct BootEnvironment { GUID id; ULONG firmware; ULONGLONG flags; } info{};
    ULONG length = 0;
    require(NtQuerySystemInformation(static_cast<SYSTEM_INFORMATION_CLASS>(90),
        &info, sizeof(info), &length) >= 0 && length >= sizeof(GUID));
    wchar_t text[39]{};
    require(!IsEqualGUID(info.id, GUID_NULL) && StringFromGUID2(info.id, text, ARRAYSIZE(text)) == 39);
    text[37] = 0;
    wprintf(L"%ls\n", text + 1);
}

void selfTest() {
    // Offline tests: a null engine builds the actual filters but never
    // opens a WFP session or modifies the host.
    for (auto layer : layers) {
        Rules rules{nullptr, layer};
        FWP_BYTE_BLOB id{};
        rules.base(&id);
        rules.tunnel(42);
        require(rules.count == (layer.ipv6 ? (layer.inbound ? 8u : 9u) : 4u));
        if (!layer.inbound) {
            const auto before = rules.count;
            rules.split(&id);
            require(rules.count == before + 2);
            Address ip(layer.ipv6 ? L"2001:db8::1" : L"203.0.113.1");
            rules.application(8, &id, ip, 443, IPPROTO_TCP);
            rules.application(9, &id, ip, 443, IPPROTO_UDP);
        }
    }
    testDns();
}
} // namespace

int wmain(int argc, wchar_t** argv) {
    try {
        win(SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32));
        const std::wstring op = argc > 1 ? argv[1] : L"";
        if (argc == 2 && op == L"boot-id") { printBootId(); return 0; }
        if (argc == 2 && op == L"self-test") selfTest();
        else if (argc == 2 && op == L"validate-policy") validatePolicy();
        else if (argc == 2 && op == L"check-tun") require(tunnelLuid() != 0);
        else if (argc == 2 && op == L"status") puts(installed(Engine().handle) ? "active" : "off");
        else if (argc == 2 && op == L"unlock") replace(true);
        else if (argc == 3 && op == L"unlock") {
            require(*argv[2] && wcsspn(argv[2], L"0123456789") == wcslen(argv[2]));
            const auto until = _wcstoui64(argv[2], nullptr, 10);
            const auto now = GetTickCount64();
            require(until > now && until - now <= 90000);
            replace(true, nullptr, 0, 0, until);
        }
        else if (argc == 2 && op == L"request-unlock") requestUnlock();
        else if (argc == 2 && op == L"lock") replace(false);
        else if (argc == 4 && op == L"split") holdSplit(argv[2], argv[3]);
        else if (argc == 4 && op == L"resolve") resolve(argv[2], argv[3]);
        else if (argc == 4 && (op == L"allow" || op == L"attach")) {
            Address ip(argv[2]);
            require(*argv[3] && wcsspn(argv[3], L"0123456789") == wcslen(argv[3]) && wcslen(argv[3]) <= 5);
            wchar_t* end = nullptr;
            const auto port = wcstoul(argv[3], &end, 10);
            require(end && !*end && port && port <= 65535);
            replace(false, &ip, static_cast<UINT16>(port), op == L"attach" ? tunnelLuid() : 0);
        } else return ERROR_INVALID_PARAMETER;
        return 0;
    } catch (DWORD code) {
        fprintf(stderr, "Kill Switch: 0x%08lx\n", code);
        return 1;
    } catch (...) { return 1; }
}
