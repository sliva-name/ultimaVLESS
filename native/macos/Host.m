// Loaded by Electron's main process so that macOS sees the signed containing
// app (and its entitlements) as the activation and VPN configuration owner.
#import <Foundation/Foundation.h>
#import <SystemExtensions/SystemExtensions.h>
#import <NetworkExtension/NetworkExtension.h>
#import <Security/SecTask.h>
#import <node_api.h>

static NSString *const providerID = @"com.ultima.vless.PacketTunnel";
static NETunnelProviderManager *manager;

static BOOL available(void) {
    if (@available(macOS 13.0, *)) {
        NSString *ext = [NSString stringWithFormat:@"Contents/Library/SystemExtensions/%@.systemextension", providerID];
        NSString *path = [NSBundle.mainBundle.bundlePath stringByAppendingPathComponent:ext];
        if (![[NSBundle bundleWithPath:path].bundleIdentifier isEqual:providerID]) return NO;
        SecTaskRef task = SecTaskCreateFromSelf(NULL);
        if (!task) return NO;
        NSArray *types = CFBridgingRelease(SecTaskCopyValueForEntitlement(task,
            CFSTR("com.apple.developer.networking.networkextension"), NULL));
        NSNumber *install = CFBridgingRelease(SecTaskCopyValueForEntitlement(task,
            CFSTR("com.apple.developer.system-extension.install"), NULL));
        CFRelease(task);
        return install.boolValue && [types containsObject:@"packet-tunnel-provider-systemextension"];
    }
    return NO;
}

typedef void (^Completion)(NSDictionary *);
@interface UVOperation : NSObject <OSSystemExtensionRequestDelegate>
@property (nonatomic, copy) Completion completion;
@property (nonatomic, strong) NSDictionary *request;
@property (nonatomic, strong) OSSystemExtensionRequest *activation;
@property (nonatomic, strong) UVOperation *pending;
@property (nonatomic) BOOL strict;
@property (nonatomic) BOOL awaitingApproval;
@property (nonatomic) BOOL sawStartup;
@property (nonatomic) BOOL requestedUpgrade;
@property (nonatomic) unsigned startPolls;
@end

// All operation state, including the cancellable start, belongs to the main queue.
static __weak UVOperation *pendingStart;
@implementation UVOperation

- (void)finish:(NSDictionary *)value {
    Completion complete = self.completion;
    if (!complete) return;
    self.completion = nil;
    if (pendingStart == self) pendingStart = nil;
    complete(value ?: @{@"error": @"VPN provider did not respond"});
    self.request = nil;
    self.activation = nil;
    self.pending = nil;
}

- (void)fail:(NSString *)message {
    [self finish:@{@"error": message}];
}

- (void)message:(NSString *)op {
    if (!self.completion) return;
    NETunnelProviderProtocol *profile = (NETunnelProviderProtocol *)manager.protocolConfiguration;
    if (![profile.providerBundleIdentifier isEqual:providerID] ||
        profile.includeAllNetworks != self.strict ||
        manager.connection.status != NEVPNStatusConnected) {
        [self fail:@"VPN session or protection mode changed"];
        return;
    }
    NSMutableDictionary *payload = [self.request mutableCopy];
    payload[@"op"] = op;
    NSData *data = [NSJSONSerialization dataWithJSONObject:payload options:0 error:NULL];
    NETunnelProviderSession *session = (NETunnelProviderSession *)manager.connection;
    if (!data || ![session sendProviderMessage:data returnError:NULL responseHandler:^(NSData *response) {
        dispatch_async(dispatch_get_main_queue(), ^{
            NSDictionary *reply = response ? [NSJSONSerialization JSONObjectWithData:response options:0 error:NULL] : nil;
            if (![reply isKindOfClass:NSDictionary.class] ||
                session.status != NEVPNStatusConnected ||
                ![reply[@"strict"] isEqual:@(self.strict)]) {
                [self fail:[op isEqual:@"replace"] ? @"VPN core startup or tunnel validation failed" : @"VPN provider unavailable"];
            } else {
                [self finish:reply];
            }
        });
    }]) [self fail:@"Could not contact the VPN provider"];
}

- (void)waitForConnection:(BOOL)connecting {
    if (!self.completion) return;
    NEVPNStatus status = manager.connection.status;
    if (connecting && (status == NEVPNStatusConnecting || status == NEVPNStatusReasserting))
        self.sawStartup = YES;
    if (connecting && (status == NEVPNStatusInvalid ||
        (status == NEVPNStatusDisconnected && (self.sawStartup || ++self.startPolls >= 20)))) {
        [self fail:@"VPN provider stopped during startup"];
        return;
    }
    if (connecting && status == NEVPNStatusConnected) {
        [self message:@"park"];
    } else if (!connecting && (status == NEVPNStatusDisconnected || status == NEVPNStatusInvalid)) {
        [self finish:@{@"state": @"off"}];
    } else {
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 150 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
            [self waitForConnection:connecting];
        });
    }
}

- (void)configure {
    if (!self.completion) return;
    if (!manager) manager = [NETunnelProviderManager new];
    NETunnelProviderProtocol *profile = [NETunnelProviderProtocol new];
    profile.providerBundleIdentifier = providerID;
    profile.serverAddress = @"UltimaVLESS";
    NSInteger mtu = [self.request[@"mtu"] integerValue];
    profile.providerConfiguration = @{@"strict": @(self.strict), @"mtu": @(mtu >= 1280 && mtu <= 1500 ? mtu : 1400)};
    profile.includeAllNetworks = self.strict;
    profile.excludeLocalNetworks = NO;
    manager.protocolConfiguration = profile;
    manager.localizedDescription = @"UltimaVLESS";
    manager.enabled = YES;
    manager.onDemandEnabled = NO;
    [manager saveToPreferencesWithCompletionHandler:^(NSError *error) {
        if (!self.completion) return;
        if (error) { manager = nil; [self fail:@"VPN profile approval failed"]; return; }
        [manager loadFromPreferencesWithCompletionHandler:^(NSError *error) {
            if (!self.completion) return;
            if (error || manager.protocolConfiguration.includeAllNetworks != self.strict ||
                ![manager.connection startVPNTunnelAndReturnError:NULL]) {
                manager = nil;
                [self fail:@"macOS could not start the VPN"];
                return;
            }
            [self waitForConnection:YES];
        }];
    }];
}

- (void)perform {
    if (!self.completion) return;
    NSString *op = self.request[@"op"];
    NEVPNStatus status = manager.connection.status;
    BOOL off = !manager || status == NEVPNStatusDisconnected || status == NEVPNStatusInvalid;
    if ([op isEqual:@"cleanup"]) {
        // Only a prior ordinary tunnel can be released without user intent.
        if (off || manager.protocolConfiguration.includeAllNetworks) {
            [self finish:@{@"state": @"off"}];
            return;
        }
        [manager.connection stopVPNTunnel];
        [self waitForConnection:NO];
        return;
    }
    if ([op isEqual:@"ensure"]) {
        if (!off) {
            BOOL current = manager.protocolConfiguration.includeAllNetworks;
            if (current && !self.strict) {
                [self fail:@"Release the strict VPN first"];
                return;
            }
            if (!current && self.strict && !self.requestedUpgrade && status != NEVPNStatusDisconnecting) {
                // includeAllNetworks is fixed for the lifetime of a session.
                self.requestedUpgrade = YES;
                [manager.connection stopVPNTunnel];
            } else if (current == self.strict && status == NEVPNStatusConnected) {
                [self message:@"park"];
                return;
            }
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 150 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
                [self perform];
            });
            return;
        }
        self.activation = [OSSystemExtensionRequest activationRequestForExtension:providerID
                                                                           queue:dispatch_get_main_queue()];
        self.activation.delegate = self;
        [OSSystemExtensionManager.sharedManager submitRequest:self.activation];
    } else if ([op isEqual:@"release"]) {
        if (off) { [self finish:@{@"state": @"off"}]; return; }
        if (manager.protocolConfiguration.includeAllNetworks != self.strict) {
            [self fail:@"Refusing to release a different VPN policy"];
            return;
        }
        [manager.connection stopVPNTunnel];
        [self waitForConnection:NO];
    } else if ([op isEqual:@"status"] && !off && status != NEVPNStatusConnected) {
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 150 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
            [self perform];
        });
    } else if (off && [op isEqual:@"status"]) {
        [self finish:@{@"state": @"off"}];
    } else {
        [self message:op];
    }
}

- (void)begin {
    NSString *op = self.request[@"op"];
    NSString *token = self.request[@"requestId"];
    if ([op isEqual:@"cancel"]) {
        UVOperation *target = pendingStart;
        if ([token isKindOfClass:NSString.class] && [target.request[@"requestId"] isEqual:token]) {
            [target fail:@"VPN startup cancelled"];
        }
        [self finish:@{@"state": @"off"}];
        return;
    }
    if ([op isEqual:@"ensure"] || [op isEqual:@"replace"]) pendingStart = self;
    self.pending = self; // OSSystemExtensionRequest's delegate is weak.
    self.strict = [self.request[@"strict"] boolValue];
    int seconds = [self.request[@"op"] isEqual:@"ensure"] ? 120 : 25;
    __weak UVOperation *weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, seconds * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        [weakSelf fail:weakSelf.awaitingApproval ? @"Approve UltimaVLESS in System Settings and reconnect" : @"VPN operation timed out"];
    });
    if (manager && manager.connection.status != NEVPNStatusInvalid) { [self perform]; return; }
    [NETunnelProviderManager loadAllFromPreferencesWithCompletionHandler:^(NSArray<NETunnelProviderManager *> *list, NSError *error) {
        if (!self.completion) return;
        if (error) { [self fail:@"Cannot read macOS VPN settings"]; return; }
        manager = nil;
        for (NETunnelProviderManager *candidate in list) {
            NETunnelProviderProtocol *profile = (NETunnelProviderProtocol *)candidate.protocolConfiguration;
            if ([profile.providerBundleIdentifier isEqual:providerID]) {
                manager = candidate;
                break;
            }
        }
        [self perform];
    }];
}

- (void)requestNeedsUserApproval:(OSSystemExtensionRequest *)request {
    self.awaitingApproval = YES;
}
- (OSSystemExtensionReplacementAction)request:(OSSystemExtensionRequest *)request
    actionForReplacingExtension:(OSSystemExtensionProperties *)old withExtension:(OSSystemExtensionProperties *)next {
    if (!self.completion ||
        [old.bundleVersion compare:next.bundleVersion options:NSNumericSearch] == NSOrderedDescending)
        return OSSystemExtensionReplacementActionCancel;
    return OSSystemExtensionReplacementActionReplace;
}
- (void)request:(OSSystemExtensionRequest *)request didFinishWithResult:(OSSystemExtensionRequestResult)result {
    self.awaitingApproval = NO;
    if (result == OSSystemExtensionRequestCompleted) [self configure];
    else [self fail:@"Restart macOS to finish activating UltimaVLESS"];
}
- (void)request:(OSSystemExtensionRequest *)request didFailWithError:(NSError *)error {
    [self fail:[NSString stringWithFormat:@"Network Extension activation failed (%ld). Check /Applications and System Settings.", (long)error.code]];
}
@end

static void deliver(napi_env env, napi_value callback, void *context, void *payload) {
    NSData *data = CFBridgingRelease(payload);
    if (!env) return;
    napi_value value, undefined;
    napi_get_undefined(env, &undefined);
    napi_create_string_utf8(env, data.bytes, data.length, &value);
    napi_call_function(env, undefined, callback, 1, &value, NULL);
}

static napi_value run(napi_env env, napi_callback_info info) {
    size_t count = 2, length = 0;
    napi_value args[2], undefined, name;
    napi_get_undefined(env, &undefined);
    napi_get_cb_info(env, info, &count, args, NULL, NULL);
    if (count != 2 || napi_get_value_string_utf8(env, args[0], NULL, 0, &length) != napi_ok || length > 550 * 1024) {
        napi_throw_error(env, NULL, "Invalid VPN request");
        return NULL;
    }
    NSMutableData *data = [NSMutableData dataWithLength:length+1];
    napi_get_value_string_utf8(env, args[0], data.mutableBytes, length+1, &length);
    data.length = length;
    NSDictionary *request = [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL];
    napi_threadsafe_function reply;
    napi_create_string_utf8(env, "UltimaVPN", NAPI_AUTO_LENGTH, &name);
    if (![request isKindOfClass:NSDictionary.class] ||
        napi_create_threadsafe_function(env, args[1], NULL, name, 1, 1, NULL, NULL, NULL, deliver, &reply) != napi_ok) {
        napi_throw_error(env, NULL, "Invalid VPN callback");
        return NULL;
    }
    dispatch_async(dispatch_get_main_queue(), ^{
        UVOperation *op = [UVOperation new];
        op.request = request;
        op.completion = ^(NSDictionary *response) {
            NSData *encoded = [NSJSONSerialization dataWithJSONObject:response options:0 error:NULL];
            if (!encoded) encoded = [@"{\"error\":\"Invalid VPN response\"}" dataUsingEncoding:NSUTF8StringEncoding];
            void *retained = (void *)CFBridgingRetain(encoded);
            if (napi_call_threadsafe_function(reply, retained, napi_tsfn_nonblocking) != napi_ok && retained)
                CFRelease(retained);
            napi_release_threadsafe_function(reply, napi_tsfn_release);
        };
        [op begin];
    });
    return undefined;
}

NAPI_MODULE_INIT() {
    napi_value method, supported;
    napi_get_boolean(env, available(), &supported);
    napi_set_named_property(env, exports, "available", supported);
    napi_create_function(env, "request", NAPI_AUTO_LENGTH, run, NULL, &method);
    napi_set_named_property(env, exports, "request", method);
    return exports;
}
