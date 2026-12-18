const map = new Map([
  ["KeyA", 0x1E], ["KeyB", 0x30], ["KeyC", 0x2E], ["KeyD", 0x20], ["KeyE", 0x12],
  ["KeyF", 0x21], ["KeyG", 0x22], ["KeyH", 0x23], ["KeyI", 0x17], ["KeyJ", 0x24],
  ["KeyK", 0x25], ["KeyL", 0x26], ["KeyM", 0x32], ["KeyN", 0x31], ["KeyO", 0x18],
  ["KeyP", 0x19], ["KeyQ", 0x10], ["KeyR", 0x13], ["KeyS", 0x1F], ["KeyT", 0x14],
  ["KeyU", 0x16], ["KeyV", 0x2F], ["KeyW", 0x11], ["KeyX", 0x2D], ["KeyY", 0x15],
  ["KeyZ", 0x2C],
  ["Digit0", 0x0B], ["Digit1", 0x02], ["Digit2", 0x03], ["Digit3", 0x04], ["Digit4", 0x05],
  ["Digit5", 0x06], ["Digit6", 0x07], ["Digit7", 0x08], ["Digit8", 0x09], ["Digit9", 0x0A],
  ["Minus", 0x0C], ["Equal", 0x0D], ["BracketLeft", 0x1A], ["BracketRight", 0x1B],
  ["Backslash", 0x2B], ["Semicolon", 0x27], ["Quote", 0x28], ["Backquote", 0x29],
  ["Comma", 0x33], ["Period", 0x34], ["Slash", 0x35],
  ["Escape", 0x01], ["Backspace", 0x0E], ["Tab", 0x0F], ["Enter", 0x1C],
  ["Space", 0x39], ["Insert", 0x152], ["Delete", 0x153], ["Home", 0x147], ["End", 0x14F],
  ["PageUp", 0x149], ["PageDown", 0x151],
  ["ArrowLeft", 0x14B], ["ArrowRight", 0x14D], ["ArrowUp", 0x148], ["ArrowDown", 0x150],
  ["ShiftLeft", 0x2A], ["ShiftRight", 0x36], ["ControlLeft", 0x1D], ["ControlRight", 0x11D],
  ["AltLeft", 0x38], ["AltRight", 0x138], ["MetaLeft", 0x15B], ["MetaRight", 0x15C],
  ["CapsLock", 0x3A], ["NumLock", 0x45], ["ScrollLock", 0x46],
  ["Numpad0", 0x52], ["Numpad1", 0x4F], ["Numpad2", 0x50], ["Numpad3", 0x51],
  ["Numpad4", 0x4B], ["Numpad5", 0x4C], ["Numpad6", 0x4D], ["Numpad7", 0x47],
  ["Numpad8", 0x48], ["Numpad9", 0x49], ["NumpadDecimal", 0x53],
  ["NumpadAdd", 0x4E], ["NumpadSubtract", 0x4A], ["NumpadMultiply", 0x37],
  ["NumpadDivide", 0x135], ["NumpadEnter", 0x11C],
]);
for (let number = 1; number <= 10; number++) map.set(`F${number}`, 0x3A + number);
map.set("F11", 0x57);
map.set("F12", 0x58);

export function scanCodeForCode(code) {
  return map.get(code) ?? null;
}
