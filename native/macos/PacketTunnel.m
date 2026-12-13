#import <Foundation/Foundation.h>
#import <NetworkExtension/NetworkExtension.h>
#import <arpa/inet.h>
#import <fcntl.h>
#import <sys/socket.h>
#import <unistd.h>
#import "uvcore.h"

// Only the owning application can message this NETunnelProviderSession.
// The saved system profile contains no credentials. Each start is parked.
@interface UVPacketTunnel : NEPacketTunnelProvider
@property (nonatomic, strong) dispatch_queue_t work;
@property (nonatomic, strong) dispatch_source_t source;
@property (nonatomic) int peer;
@property (nonatomic) BOOL strict;
@property (nonatomic) BOOL ready;
@property (nonatomic) NSUInteger generation;
@end

@implementation UVPacketTunnel

- (instancetype)init {
    if ((self = [super init])) {
        _work = dispatch_queue_create("com.ultima.vless.packet", DISPATCH_QUEUE_SERIAL);
        _peer = -1;
    }
    return self;
}

- (void)startTunnelWithOptions:(NSDictionary *)options completionHandler:(void (^)(NSError *))done {
    NETunnelProviderProtocol *profile = (NETunnelProviderProtocol *)self.protocolConfiguration;
    self.strict = profile.includeAllNetworks;
    if (self.strict != [profile.providerConfiguration[@"strict"] boolValue]) {
        done([NSError errorWithDomain:@"UltimaVPN" code:1 userInfo:nil]);
        return;
    }
    NEPacketTunnelNetworkSettings *settings = [[NEPacketTunnelNetworkSettings alloc]
        initWithTunnelRemoteAddress:@"172.19.0.2"];
    NEIPv4Settings *v4 = [[NEIPv4Settings alloc] initWithAddresses:@[@"172.19.0.1"]
                                                     subnetMasks:@[@"255.255.255.252"]];
    NEIPv6Settings *v6 = [[NEIPv6Settings alloc] initWithAddresses:@[@"fd7a:115c:a1e0::1"]
                                             networkPrefixLengths:@[@126]];
    v4.includedRoutes = @[[NEIPv4Route defaultRoute]];
    v6.includedRoutes = @[[NEIPv6Route defaultRoute]];
    settings.IPv4Settings = v4;
    settings.IPv6Settings = v6;
    settings.MTU = profile.providerConfiguration[@"mtu"] ?: @1400;
    // The client's DNS hijack rule sends these requests through the proxy.
    settings.DNSSettings = [[NEDNSSettings alloc] initWithServers:@[@"172.19.0.2"]];
    settings.DNSSettings.matchDomains = @[@""];
    __weak UVPacketTunnel *weakSelf = self;
    dispatch_queue_t queue = self.work;
    NSUInteger generation = self.generation;
    [self setTunnelNetworkSettings:settings completionHandler:^(NSError *error) {
        dispatch_async(queue, ^{
            UVPacketTunnel *self = weakSelf;
            if (!self || generation != self.generation) {
                done([NSError errorWithDomain:NSCocoaErrorDomain code:NSUserCancelledError userInfo:nil]);
                return;
            }
            if (!error) {
                self.ready = YES;
                [self readNext:++self->_generation];
            }
            done(error);
        });
    }];
}

// The provider owns routing. Xray sees only a private connected datagram
// socket with Darwin's 4-byte family header. No private packetFlow properties.
- (void)readNext:(NSUInteger)generation {
    __weak UVPacketTunnel *weakSelf = self;
    [self.packetFlow readPacketsWithCompletionHandler:^(NSArray<NSData *> *packets, NSArray<NSNumber *> *families) {
        UVPacketTunnel *self = weakSelf;
        if (!self) return;
        dispatch_async(self.work, ^{
            if (!self.ready || generation != self.generation) return;
            if (self.peer >= 0) {
                for (NSUInteger i = 0; i < packets.count && i < families.count; i++) {
                    int af = families[i].intValue;
                    if (af != AF_INET && af != AF_INET6) continue;
                    uint32_t header = htonl(af);
                    struct iovec vec[] = {{&header, sizeof(header)}, {(void *)packets[i].bytes, packets[i].length}};
                    struct msghdr msg = {.msg_iov = vec, .msg_iovlen = 2};
                    // Full queue or a dead core means drop. Never reinject outbound packets.
                    sendmsg(self.peer, &msg, MSG_DONTWAIT);
                }
            }
            [self readNext:generation];
        });
    }];
}

- (void)drain:(int)fd {
    uint8_t bytes[65540];
    for (int i = 0; self.peer == fd && i < 64; i++) {
        ssize_t n = recv(fd, bytes, sizeof(bytes), MSG_DONTWAIT);
        if (n <= 0) return;
        if (n <= 4) continue;
        uint32_t af;
        memcpy(&af, bytes, sizeof(af));
        af = ntohl(af);
        if (!((af == AF_INET && bytes[4] >> 4 == 4) ||
              (af == AF_INET6 && bytes[4] >> 4 == 6))) continue;
        NSData *packet = [NSData dataWithBytes:bytes + 4 length:(NSUInteger)n - 4];
        [self.packetFlow writePackets:@[packet] withProtocols:@[@(af)]];
    }
}

- (void)park {
    self.peer = -1;
    if (self.source) {
        dispatch_source_cancel(self.source);
        self.source = nil;
    }
    UVStop();
}

- (BOOL)replace:(NSDictionary *)request {
    [self park];
    if (![request[@"config"] isKindOfClass:NSDictionary.class] ||
        ![request[@"endpoint"] isKindOfClass:NSString.class]) return NO;
    NSData *data = [NSJSONSerialization dataWithJSONObject:request[@"config"] options:0 error:NULL];
    if (!data || data.length > 512 * 1024) return NO;
    int pair[2];
    if (socketpair(AF_UNIX, SOCK_DGRAM, 0, pair) != 0) return NO;
    int fd = pair[0];
    int buffer = 256 * 1024;
    for (int i = 0; i < 2; i++) {
        setsockopt(pair[i], SOL_SOCKET, SO_RCVBUF, &buffer, sizeof(buffer));
        setsockopt(pair[i], SOL_SOCKET, SO_SNDBUF, &buffer, sizeof(buffer));
    }
    // Xray duplicates pair[1] synchronously before returning.
    BOOL started = UVStart(pair[1], (char *)NSBundle.mainBundle.resourcePath.fileSystemRepresentation,
        (void *)data.bytes, (int)data.length, (char *)[request[@"endpoint"] UTF8String], self.strict);
    close(pair[1]);
    if (!started || !UVProbe(8000)) {
        UVStop();
        close(fd);
        return NO;
    }
    self.peer = fd;
    self.source = dispatch_source_create(DISPATCH_SOURCE_TYPE_READ, fd, 0, self.work);
    __weak UVPacketTunnel *weakSelf = self;
    dispatch_source_set_event_handler(self.source, ^{ [weakSelf drain:fd]; });
    dispatch_source_set_cancel_handler(self.source, ^{ close(fd); });
    dispatch_resume(self.source);
    return YES;
}

- (void)handleAppMessage:(NSData *)message completionHandler:(void (^)(NSData *))reply {
    if (!reply) return;
    dispatch_async(self.work, ^{
        NSDictionary *r = message.length <= 550 * 1024 ?
            [NSJSONSerialization JSONObjectWithData:message options:0 error:NULL] : nil;
        if (!self.ready || ![r isKindOfClass:NSDictionary.class] ||
            ![r[@"op"] isKindOfClass:NSString.class] || [r[@"strict"] boolValue] != self.strict) {
            reply(nil);
            return;
        }
        NSString *op = r[@"op"];
        NSMutableDictionary *result = [@{@"strict": @(self.strict)} mutableCopy];
        if ([op isEqual:@"park"]) {
            [self park];
        } else if ([op isEqual:@"replace"]) {
            if (![self replace:r]) { reply(nil); return; }
        } else if ([op isEqual:@"resolve"] && self.peer < 0 && self.strict &&
                   [r[@"host"] isKindOfClass:NSString.class] && [r[@"resolver"] isKindOfClass:NSString.class]) {
            char *ip = UVResolve((char *)[r[@"host"] UTF8String], (char *)[r[@"resolver"] UTF8String]);
            result[@"ip"] = [NSString stringWithUTF8String:ip];
            free(ip);
        } else if ([op isEqual:@"probe"] && self.peer >= 0) {
            // Periodic probes must never block the packet queue.
            // A new connection can reuse the same integer file descriptor.
            dispatch_source_t transport = self.source;
            int timeout = [r[@"timeout"] intValue];
            dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
                BOOL ok = UVProbe(timeout);
                dispatch_async(self.work, ^{
                    if (self.source != transport || !ok) { reply(nil); return; }
                    result[@"state"] = @"running";
                    reply([NSJSONSerialization dataWithJSONObject:result options:0 error:NULL]);
                });
            });
            return;
        } else if ([op isEqual:@"stats"] && self.peer >= 0) {
            result[@"uploadBytes"] = @(UVCounter(1));
            result[@"downloadBytes"] = @(UVCounter(0));
        } else if (![op isEqual:@"status"]) {
            reply(nil);
            return;
        }
        result[@"state"] = self.peer < 0 ? @"parked" : @"running";
        reply([NSJSONSerialization dataWithJSONObject:result options:0 error:NULL]);
    });
}

- (void)stopTunnelWithReason:(NEProviderStopReason)reason completionHandler:(void (^)(void))done {
    dispatch_async(self.work, ^{
        self.ready = NO;
        self.generation++;
        [self park];
        done();
    });
}
@end

int main(void) {
    @autoreleasepool {
        [NEProvider startSystemExtensionMode];
    }
    dispatch_main();
}
