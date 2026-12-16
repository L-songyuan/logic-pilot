#include "../audio-unit/NoteMap.hpp"
#include <cassert>
#include <cstdio>

using namespace pilot::midifx;
int main() {
    NoteMap m;
    unsigned cases = 0;
    // Every pitch, channel and legal transposition, including out-of-range
    // suppression, pressure and release under a changed parameter.
    for (int delta = -24; delta <= 24; delta++)
        for (unsigned ch = 0; ch < 16; ch++)
            for (int pitch = 0; pitch <= 127; pitch++) {
                const int out = pitch + delta;
                const bool valid = out >= 0 && out < 128;
                Event e{51, uint8_t(0x90 | ch), uint8_t(pitch), 101};
                assert(m.process(e, delta, 50) == valid);
                assert(!valid || (e.a == out && e.b == 51 && e.offset == 51 && e.channel() == ch));
                Event pressure{71, uint8_t(0xa0 | ch), uint8_t(pitch), 74};
                assert(m.process(pressure, -delta, 175) == valid);
                assert(!valid || (pressure.a == out && pressure.b == 74));
                Event off{97, uint8_t(0x80 | ch), uint8_t(pitch), 39};
                assert(m.process(off, -delta, 72) == valid);
                assert(!valid || (off.a == out && off.b == 39 && off.channel() == ch));
                assert(!m.held());
                cases++;
            }
    for (int i = 0; i < 12; i++) {
        Event on{0, 0x9f, 60, 127};
        assert(m.process(on, i, 200) == (i < 8));
        if (i < 8)
            assert(on.b == 127);
    }
    assert(m.held() == 8 && m.liveChannels() == 0x8000);
    for (int i = 0; i < 12; i++) {
        Event off{0, 0x9f, 60, 0};
        assert(m.process(off, -7, 100) == (i < 8));
        if (i < 8)
            assert(off.a == i + 60 && off.b == 0);
    }
    assert(!m.held());
    Event attack{0, 0x93, 60, 1}, sustain{0, 0xb3, 64, 127}, all{0, 0xb3, 123, 0}, clear{0, 0xb3, 121, 0};
    assert(m.process(attack, 0, 1) && attack.b == 1);
    assert(m.process(sustain, 0, 1) && m.liveChannels() == 8);
    assert(m.process(all, 0, 1) && !m.held() && m.liveChannels() == 8);
    assert(m.process(clear, 0, 1) && !m.liveChannels());
    for (uint8_t code : {0xb2, 0xc2, 0xd2, 0xe2}) {
        Event data{6, code, 3, 72};
        assert(m.process(data, 12, 10) && data.status == code && data.a == 3 && data.b == 72 &&
               data.offset == 6);
    }
    Events<8> q;
    std::array<Event, 8> dest{};
    unsigned count = 0;
    for (int i = 0; i < 8; i++)
        assert(q.push({unsigned(i), 0x90, 39, 20}));
    assert(!q.push({0, 0x80, 39, 0}));
    assert(!q.drain(dest, count) && count == 0 && q.overruns == 1);
    assert(q.push({42, 0x91, 10, 40}) && q.drain(dest, count) && count == 1 && dest[0].offset == 42);
    assert(!q.push({0, 0xf0, 6, 6}) && !q.push({0, 0x90, 128, 6}));
    std::printf("%u pitch/channel/transpose cases plus overlapping voices, sustain and overflow verified.\n",
                cases);
}
