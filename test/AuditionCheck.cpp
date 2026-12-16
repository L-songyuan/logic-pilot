#include "../audio-unit/Audition.hpp"
#include <cassert>
#include <cstdio>
#include <thread>
using namespace pilot;
int main() {
    Audition slot;
    Monitor display;
    Snapshot state;
    state.v[Snapshot::channels] = 2;
    state.v[Snapshot::appliedTag] = 7;
    state.v[Snapshot::rate] = 48000;
    state.v[Snapshot::playing] = 1;
    state.v[Snapshot::recording] = 0;
    state.v[Snapshot::timelineFrame] = 0;
    std::array<float, 480> left{}, right{};
    left[0] = .25f;
    right[0] = -.25f;
    const std::string id = "au-aaaaaaaaaaaaaaaa",
                      token = " " + id + " 7 22222222-4455-6666-8888-111111111111";
    auto send = [&](std::string line) { return slot.command(line, id, 7, false, display); };
    auto begin = [&] {
        state.v[Snapshot::timelineFrame] = 0;
        display.publish(state);
        assert(send("EXCERPT" + token + " 400 ALLOW").contains("armed"));
        assert(!send("EXCERPT" + token + " 400 ALLOW").contains("armed"));
    };
    auto append = [&] {
        slot.append(state, left.data(), right.data(), 480);
        state.v[Snapshot::timelineFrame] += 480;
    };
    assert(!slot.active() && slot.service() < 0);
    for (int i = 0; i < 40; i++)
        append();
    assert(!slot.active() && send("FETCH" + token + " 0").contains("refused"));
    display.publish(state);
    assert(send("EXCERPT" + token + " 400").contains("refused"));
    assert(send("EXCERPT" + token + " 399 ALLOW").contains("refused"));
    for (auto index : {Snapshot::channels, Snapshot::appliedTag, Snapshot::playing, Snapshot::recording,
                       Snapshot::timelineFrame, Snapshot::rate}) {
        begin();
        append();
        const auto previous = state.v[index];
        state.v[index] = NAN;
        append();
        state.v[index] = previous;
        assert(send("FETCH" + token + " 0").contains("refused"));
    }
    begin();
    append();
    state.v[Snapshot::timelineFrame]++;
    append();
    assert(send("FETCH" + token + " 0").contains("refused"));
    begin();
    append();
    slot.interrupt();
    assert(send("FETCH" + token + " 0").contains("refused"));
    begin();
    for (int i = 0; i < 40; i++)
        append();
    assert(!slot.active());
    assert(send("FETCH" + token + " 0").contains("pcm"));
    assert(send("FETCH" + token + " 19200").contains("refused"));
    assert(send("FETCH" + token + "a 0").contains("refused"));
    assert(send("DISCARD" + token).contains("verified"));
    assert(send("FETCH" + token + " 0").contains("refused"));
    begin();
    append();
    std::this_thread::sleep_for(std::chrono::milliseconds(750));
    assert(slot.service() == -1 && send("FETCH" + token + " 0").contains("refused"));
    for (int i = 0; i < 200; i++) {
        begin();
        std::thread writer([&] {
            for (int n = 0; n < 44; n++)
                append();
        });
        send("DISCARD" + token);
        writer.join();
        assert(slot.service() == -1 && !slot.active());
    }
    std::puts("Authorised excerpts only, no rolling history, discontinuity and expiry guards, concurrent "
              "cleanup passed.");
}
