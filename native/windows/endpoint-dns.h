// Bootstrap a hostname while the default deny is already in place. The only
// temporary permission belongs to this helper, only to the configured DoH IP.
// No Windows resolver, proxy discovery, redirects or plaintext fallback.
using Http = std::unique_ptr<void, decltype(&WinHttpCloseHandle)>;
Http http(HINTERNET handle) {
    win(handle != nullptr);
    return Http(handle, WinHttpCloseHandle);
}

std::vector<BYTE> question(const wchar_t* name, WORD type) {
    std::vector<BYTE> bytes(4096);
    DWORD length = static_cast<DWORD>(bytes.size());
    auto msg = reinterpret_cast<PDNS_MESSAGE_BUFFER>(bytes.data());
    win(DnsWriteQuestionToBuffer_W(msg, &length, name, type, 0, TRUE));
    bytes.resize(length);
    return bytes;
}

std::wstring parseAnswer(std::vector<BYTE>& bytes, WORD type) {
    require(bytes.size() >= sizeof(DNS_HEADER) && bytes.size() <= 65535);
    auto msg = reinterpret_cast<PDNS_MESSAGE_BUFFER>(bytes.data());
    DNS_BYTE_FLIP_HEADER_COUNTS(&msg->MessageHead);
    require(msg->MessageHead.IsResponse && msg->MessageHead.ResponseCode == 0 &&
            !msg->MessageHead.Truncation && msg->MessageHead.QuestionCount == 1);
    PDNS_RECORD records = nullptr;
    auto status = DnsExtractRecordsFromMessage_W(msg, static_cast<WORD>(bytes.size()), &records);
    if (status == DNS_INFO_NO_RECORDS) return {};
    check(status);
    wchar_t result[INET6_ADDRSTRLEN]{};
    for (auto entry = records; entry; entry = entry->pNext) {
        if (entry->wType != type || entry->Flags.S.Section != DnsSectionAnswer) continue;
        if (type == DNS_TYPE_A) InetNtopW(AF_INET, &entry->Data.A.IpAddress, result, ARRAYSIZE(result));
        else InetNtopW(AF_INET6, &entry->Data.AAAA.Ip6Address, result, ARRAYSIZE(result));
        break;
    }
    if (records) DnsRecordListFree(records, DnsFreeRecordList);
    return result;
}

void resolve(const wchar_t* name, const wchar_t* server) {
    Address ip(server);
    AppId app(executable());
    Engine session(true);
    check(FwpmTransactionBegin0(session.handle, 0));
    require(installed(session.handle));
    Rules{session.handle, layers[ip.ipv6 ? 1 : 0]}.application(dohSlot, app.id, ip, 443, IPPROTO_TCP);
    check(FwpmTransactionCommit0(session.handle));
    auto client = http(WinHttpOpen(L"UltimaVLESS", WINHTTP_ACCESS_TYPE_NO_PROXY,
                                   WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0));
    win(WinHttpSetTimeouts(client.get(), 2000, 2500, 2500, 3000));
    auto connection = http(WinHttpConnect(client.get(), server, 443, 0));
    for (WORD type : std::array<WORD, 2>{DNS_TYPE_A, DNS_TYPE_AAAA}) {
        auto body = question(name, type);
        auto request = http(WinHttpOpenRequest(connection.get(), L"POST", L"/dns-query", nullptr,
                            WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES, WINHTTP_FLAG_SECURE));
        DWORD never = WINHTTP_OPTION_REDIRECT_POLICY_NEVER;
        win(WinHttpSetOption(request.get(), WINHTTP_OPTION_REDIRECT_POLICY, &never, sizeof(never)));
        DWORD n = static_cast<DWORD>(body.size());
        win(WinHttpSendRequest(request.get(),
            L"Content-Type: application/dns-message\r\nAccept: application/dns-message\r\n",
            static_cast<DWORD>(-1), body.data(), n, n, 0));
        win(WinHttpReceiveResponse(request.get(), nullptr));
        DWORD code = 0, len = sizeof(code);
        win(WinHttpQueryHeaders(request.get(), WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                                WINHTTP_HEADER_NAME_BY_INDEX, &code, &len, WINHTTP_NO_HEADER_INDEX));
        require(code == 200);
        std::vector<BYTE> reply(65536);
        DWORD total = 0, read = 0;
        do {
            win(WinHttpReadData(request.get(), reply.data() + total,
                                static_cast<DWORD>(reply.size()) - total, &read));
            total += read;
            require(total < reply.size());
        } while (read);
        reply.resize(total);
        const auto answer = parseAnswer(reply, type);
        if (!answer.empty()) {
            wprintf(L"%ls\n", answer.c_str());
            return;
        }
    }
    throw DWORD(DNS_INFO_NO_RECORDS);
}

void testDns() {
    auto packet = question(L"vpn.example", DNS_TYPE_A);
    require(packet.size() == 29 && packet[5] == 1);
    packet[2] = 0x81;
    packet[3] = 0x80;
    packet[7] = 1;
    packet.insert(packet.end(), {0xc0,12, 0,1, 0,1, 0,0,0,60, 0,4, 203,0,113,1});
    const auto parsed = parseAnswer(packet, DNS_TYPE_A);
    require(parsed == L"203.0.113.1");
}
