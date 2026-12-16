#pragma once
#include <AudioToolbox/AudioToolbox.h>
#include <cstdint>

// A fixed-width, pointer-free property works both directly and via the macOS
// out-of-process AU host. Only the AU's editor reads this property.
namespace pilot {
constexpr AudioUnitPropertyID progressProperty = 0x506c4473; // PlDs
struct DisplayPacket {
    uint32_t version{3}, revision{0};
    float effective[3]{};
    float left{0}, right{0};
    uint32_t channels{0}, bypass{0}, automation{0}, audition{0};
    char message[8192]{};
};
} // namespace pilot

namespace pilot {
// Editor-to-processor requests, never render commands or persisted parameters.
constexpr AudioUnitPropertyID requestProperty = 0x506c5271;
struct UserRequest {
    uint32_t version{1}, revision{}, command{}, sequence{};
};
}
