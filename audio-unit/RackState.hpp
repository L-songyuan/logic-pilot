#pragma once
#import <Foundation/Foundation.h>
#include <CommonCrypto/CommonDigest.h>
#include <AudioUnit/AudioUnit.h>
#include <cmath>
#include <string>

namespace pilot::rack {
// All JSON, hashing and plug-in class-info calls run on a control thread.
// There is no pathname, component selector, preset bookmark or MIDI command
// in the rack protocol. The only hosted component is the registered Vital AU.
constexpr size_t MaxPatch = 1024 * 1024;
inline NSString *digest(NSData *bytes) {
    unsigned char hash[CC_SHA256_DIGEST_LENGTH];
    CC_SHA256(bytes.bytes, CC_LONG(bytes.length), hash);
    char out[65]{};
    for (int i = 0; i < 32; ++i)
        snprintf(out + i * 2, 3, "%02x", hash[i]);
    return [NSString stringWithUTF8String:out];
}
inline NSDictionary *parse(NSData *bytes) {
    if (!bytes.length || bytes.length > MaxPatch)
        return nil;
    id value = [NSJSONSerialization JSONObjectWithData:bytes options:0 error:nil];
    return [value isKindOfClass:NSDictionary.class] ? value : nil;
}
inline NSData *encode(id object) {
    return object ? [NSJSONSerialization
                        dataWithJSONObject:object
                                   options:NSJSONWritingSortedKeys | NSJSONWritingWithoutEscapingSlashes
                                     error:nil]
                  : nil;
}
inline std::string reply(NSDictionary *object) {
    auto data = encode(object);
    return data ? std::string(static_cast<const char *>(data.bytes), data.length) : "{}";
}
inline std::string refuse(NSString *code) {
    return reply(@{
        @"status" : @"refused",
        @"code" : code,
        @"message" : @"Rack did not switch patches. Inspect the instance, host state and revision."
    });
}
inline NSData *readState(AudioUnit unit) {
    CFPropertyListRef info = nullptr;
    UInt32 n = sizeof(info);
    if (AudioUnitGetProperty(unit, kAudioUnitProperty_ClassInfo, 0, 0, &info, &n) || !info)
        return nil;
    NSDictionary *object = CFBridgingRelease(info);
    NSData *raw = object[@"jucePluginState"];
    if (![raw isKindOfClass:NSData.class] || raw.length > MaxPatch)
        return nil;
    size_t len = raw.length;
    while (len && static_cast<const char *>(raw.bytes)[len - 1] == 0)
        --len;
    return [raw subdataWithRange:NSMakeRange(0, len)];
}
inline bool validPreset(NSDictionary *value, NSDictionary *base) {
    NSDictionary *s = value[@"settings"];
    NSDictionary *defaults = base[@"settings"];
    if (![s isKindOfClass:NSDictionary.class] || ![value[@"synth_version"] isEqual:base[@"synth_version"]] ||
        ![value[@"preset_name"] isKindOfClass:NSString.class] || [value[@"preset_name"] length] > 120 ||
        ![s[@"sample_on"] isEqual:@0] || s.count != defaults.count ||
        ![value[@"tuning"] isEqual:base[@"tuning"]])
        return false;
    for (NSString *key in defaults) {
        id x = s[key];
        id y = defaults[key];
        if ([y isKindOfClass:NSNumber.class]) {
            if (![x isKindOfClass:NSNumber.class] || !std::isfinite([x doubleValue]) ||
                std::abs([x doubleValue]) > 1e8)
                return false;
        } else if ([y isKindOfClass:NSArray.class]) {
            if (![x isKindOfClass:NSArray.class] || [x count] != [y count])
                return false;
        } else if (![key isEqual:@"sample"] && ![x isEqual:y])
            return false;
    }
    // Only the rack compiler's three additive tables and fixed sample shape.
    NSDictionary *sample = s[@"sample"];
    if (![sample isKindOfClass:NSDictionary.class] || ![sample[@"length"] isEqual:@44100] ||
        ![sample[@"samples"] isKindOfClass:NSString.class] || [sample[@"samples"] length] != 117600)
        return false;
    if (![sample[@"name"] isEqual:@"Soft White Noise"]) {
        // Fresh instances generate different bytes for the unused noise source.
        NSMutableDictionary *fresh = [defaults mutableCopy];
        if (![sample[@"name"] isEqual:defaults[@"sample"][@"name"]])
            return false;
        fresh[@"sample"] = sample;
        return [s isEqual:fresh];
    }
    for (id item in s[@"wavetables"]) {
        if (![item isKindOfClass:NSDictionary.class])
            return false;
        NSArray *groups = item[@"groups"];
        if (![groups isKindOfClass:NSArray.class] || groups.count != 1 ||
            ![groups[0] isKindOfClass:NSDictionary.class])
            return false;
        NSArray *components = groups[0][@"components"];
        if (![components isKindOfClass:NSArray.class] || components.count != 1 ||
            ![components[0] isKindOfClass:NSDictionary.class] ||
            ![components[0][@"type"] isEqual:@"Wave Source"])
            return false;
        NSArray *keys = components[0][@"keyframes"];
        if (![keys isKindOfClass:NSArray.class] || !keys.count || keys.count > 8)
            return false;
        int previous = -1;
        for (id frame in keys) {
            if (![frame isKindOfClass:NSDictionary.class] ||
                ![frame[@"position"] isKindOfClass:NSNumber.class] ||
                [frame[@"position"] intValue] <= previous || [frame[@"position"] intValue] > 255 ||
                ![frame[@"wave_data"] isKindOfClass:NSString.class] || [frame[@"wave_data"] length] != 10924)
                return false;
            previous = [frame[@"position"] intValue];
        }
    }
    for (id route in s[@"modulations"]) {
        if (![route isKindOfClass:NSDictionary.class] || ![route[@"source"] isKindOfClass:NSString.class] ||
            ![route[@"destination"] isKindOfClass:NSString.class])
            return false;
    }
    for (id lfo in s[@"lfos"]) {
        if (![lfo isKindOfClass:NSDictionary.class] || ![lfo[@"num_points"] isKindOfClass:NSNumber.class])
            return false;
        NSInteger n = [lfo[@"num_points"] integerValue];
        if (n < 2 || n > 64)
            return false;
        for (NSString *key in @[ @"points", @"powers" ]) {
            NSArray *values = lfo[key];
            if (![values isKindOfClass:NSArray.class] ||
                values.count != NSUInteger([key isEqual:@"points"] ? 2 * n : n))
                return false;
            for (id v in values)
                if (![v isKindOfClass:NSNumber.class] || !std::isfinite([v doubleValue]) ||
                    fabs([v doubleValue]) > 20)
                    return false;
        }
    }
    return true;
}
inline bool samePatch(NSDictionary *a, NSDictionary *b) {
    if (![a[@"preset_name"] isEqual:b[@"preset_name"]] || ![a[@"synth_version"] isEqual:b[@"synth_version"]])
        return false;
    NSDictionary *before = a[@"settings"], *after = b[@"settings"];
    if (before.count != after.count)
        return false;
    for (NSString *key in before) {
        id x = before[key], y = after[key];
        if ([x isKindOfClass:NSNumber.class]) {
            double e = [x doubleValue];
            if (![y isKindOfClass:NSNumber.class] ||
                std::abs(e - [y doubleValue]) > std::max(2e-5, 2e-6 * std::abs(e)))
                return false;
        } else if ([key isEqual:@"sample"] && [before[@"sample_on"] isEqual:@0] &&
                   [after[@"sample_on"] isEqual:@0]) {
            // Vital adds four leading samples to its disabled noise buffer on
            // each reload. The sampler must stay off. The preset kept by the
            // rack always retains the original bytes, not a shifted copy.
            if (![x[@"length"] isEqual:y[@"length"]] || ![x[@"name"] isEqual:y[@"name"]] ||
                ![x[@"sample_rate"] isEqual:y[@"sample_rate"]])
                return false;
        } else if (![x isEqual:y])
            return false;
    }
    for (auto k : {"macro1", "macro2", "macro3", "macro4"}) {
        NSString *key = [NSString stringWithUTF8String:k];
        if (![a[key] isEqual:b[key]])
            return false;
    }
    return true;
}
inline NSData *loadVerified(AudioUnit unit, NSData *bytes, NSDictionary *defaults) {
    NSDictionary *source = parse(bytes);
    if (!validPreset(source, defaults))
        return nil;
    CFPropertyListRef base = nullptr;
    UInt32 size = sizeof(base);
    if (AudioUnitGetProperty(unit, kAudioUnitProperty_ClassInfo, 0, 0, &base, &size) || !base)
        return nil;
    NSMutableDictionary *info = [(__bridge NSDictionary *)base mutableCopy];
    CFRelease(base);
    NSMutableData *z = [bytes mutableCopy];
    [z increaseLengthBy:1];
    [info removeObjectForKey:@"data"];
    info[@"jucePluginState"] = z;
    CFPropertyListRef preset = (__bridge CFPropertyListRef)info;
    if (AudioUnitSetProperty(unit, kAudioUnitProperty_ClassInfo, 0, 0, &preset, sizeof(preset)))
        return nil;
    NSData *back = readState(unit);
    return samePatch(source, parse(back)) ? bytes : nil;
}
} // namespace pilot::rack
