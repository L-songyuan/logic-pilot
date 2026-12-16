// Optional Logic Pro Scripter MIDI FX. Insert only on an intended instrument strip.
// Learn each destination from its Target menu. Source is MIDI channel 16, CC 102–109.
// Other events pass through unchanged. This script does not access files or networks.
var PluginParameters = [];
for (var slot = 1; slot <= 8; slot++) {
  PluginParameters.push({ name: "Pilot " + slot, type: "target" });
}
function HandleMIDI(message) {
  var mapped =
    message instanceof ControlChange &&
    message.channel === 16 &&
    message.number >= 102 &&
    message.number <= 109;
  if (!mapped) {
    message.send();
    return;
  }
  var routed = new TargetEvent();
  routed.target = "Pilot " + (message.number - 101);
  routed.value = Math.min(1, Math.max(0, message.value / 127));
  routed.send();
}
