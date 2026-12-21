import { Modal } from "../../ui";
import { bindingsBySection, formatCombo, IS_MAC } from "../../keymap";

type ShortcutsModalProps = {
  onClose: () => void;
};

// Global actions come from the keymap. The focused panel owns these
// gestures, so the same key can do different things in different viewers.
const local = [
  { section: "Terminals & VNC", entries: [
    ["Select locally in tmux or an agent", IS_MAC ? "⌥ drag" : "Shift drag"],
    ["Copy selection or remote offer", IS_MAC ? "⌘C" : "Ctrl+Shift+C"],
    ["Paste in terminal", IS_MAC ? "⌘V" : "Ctrl+Shift+V"],
    ["Release VNC keyboard", IS_MAC ? "⌃⌥Esc" : "Ctrl+Alt+Esc"],
    ["Pan VNC at 1:1", IS_MAC ? "⌥ scroll" : "Alt scroll"],
  ] },
  { section: "Project Canvas", entries: [
    ["Pan on the background", "Drag or scroll"],
    ["Zoom at pointer", IS_MAC ? "⌘ scroll" : "Ctrl scroll"],
    ["Dock and link a window", IS_MAC ? "⇧ drag" : "Shift drag"],
    ["Move parent alone", IS_MAC ? "⌥ drag" : "Alt drag"],
    ["Terminal text size", IS_MAC ? "⌘+ / ⌘−" : "Ctrl+ / Ctrl−"],
    ["Reset text size", IS_MAC ? "⌘0" : "Ctrl+0"],
  ] },
  { section: "Media Player", entries: [
    ["Play or pause", "Space / K"],
    ["Previous or next video frame", "← / →"],
    ["Skip 5 seconds", "J / L"],
    ["Adjust volume", "↓ / ↑"],
    ["Mute or unmute", "M"],
    ["Expand or restore", "F"],
  ] },
  { section: "3D Viewport", entries: [
    ["Orbit", "Arrow keys"],
    ["Pan", IS_MAC ? "⇧ drag" : "Shift drag"],
    ["Zoom", "+ / −"],
    ["Frame model", "F"],
    ["Play clip or spin model", "Space"],
  ] },
];

export function ShortcutGuide() {
  const groups = bindingsBySection().map(group => ({
    section: String(group.section),
    entries: group.bindings.map(binding => [binding.title, formatCombo(binding, IS_MAC)]),
  }));
  return (
    <div className="shortcutsGrid">
      {[...groups, ...local].map(group => (
        <div key={group.section} className="shortcutsSection">
          <div className="shortcutsSectionTitle">{group.section}</div>
          {group.entries.map(([title, keys]) => (
            <div key={title} className="shortcutsRow">
              <span className="shortcutsLabel">{title}</span>
              <kbd className="shortcutsKeys">{keys}</kbd>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

export function ShortcutsModal({ onClose }: ShortcutsModalProps) {
  return (
    <Modal
      title="Keyboard shortcuts"
      onClose={onClose}
      className="shortcutsModal"
      actions={
        <button type="button" className="btn" onClick={onClose}>
          Close
        </button>
      }
    >
      <ShortcutGuide />
      <div className="hint">
        Click a viewer to use its shortcuts. Escape closes search, panels and dialogs in order.
      </div>
    </Modal>
  );
}
