#include "../audio-unit/Curve.hpp"
#include <cassert>
#include <thread>
#include <cstdio>
int main() {
    pilot::SharedCurve shared;
    pilot::Curve c{}, loaded{};
    assert(shared.load(loaded) && !loaded.count);
    c.count = 3;
    c.beat[0] = 2;
    c.beat[1] = 3;
    c.beat[2] = 5;
    c.value[0] = -3;
    c.value[1] = 0;
    c.value[2] = 6;
    c.base = 0;
    c.tag = 1;
    shared.publish(c);
    assert(shared.load(loaded) && loaded.revision == 1);
    assert(loaded.interpolate(2.5) == -1.5f && loaded.interpolate(4) == 3);
    for (double beat : {2., 3., 3.5, 5.})
        assert(loaded.applicable(beat, 1, 0, true, true));
    for (double beat : {0., 1.95, 5.01, 800.})
        assert(!loaded.applicable(beat, 1, 0, true, true));
    assert(!loaded.applicable(3, 1, 0, true, false)); // recording or unknown
    assert(!loaded.applicable(3, 1, 0, false, true));
    assert(!loaded.applicable(3, 2, 0, true, true));
    assert(!loaded.applicable(3, 1, 1, true, true));
    assert(!loaded.applicable(NAN, 1, 0, true, true));
    std::atomic<bool> done{false};
    std::thread writer([&] {
        for (unsigned i = 1; i <= 50000; ++i) {
            c.tag = i % 900;
            c.count = 48;
            for (unsigned j = 0; j < c.count; j++) {
                c.value[j] = float(c.tag);
                c.beat[j] = j + 1;
            }
            shared.publish(c);
        }
        done = true;
    });
    uint64_t prev = 0;
    while (!done) {
        if (!shared.load(loaded))
            continue;
        assert(loaded.revision >= prev);
        prev = loaded.revision;
        if (loaded.count != 48)
            continue;
        for (unsigned i = 0; i < loaded.count; i++)
            assert(loaded.value[i] == float(loaded.tag) && loaded.beat[i] == i + 1);
    }
    writer.join();
    assert(shared.load(loaded) && loaded.revision == 50001);
    shared.publish({});
    assert(shared.load(loaded) && !loaded.count);
    std::puts(
        "50,000 concurrent updates, interpolation, boundaries, host state, tag, base and clearing passed.");
}
