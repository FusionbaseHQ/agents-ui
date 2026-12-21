import React, { useContext, useState } from "react";
import type { VncPasswordMode } from "./vncTypes";

// A password opt-in belongs to the storage mode shown beside the checkbox.
// If the mode changes while the connection form is open, ask again.
type Storage = VncPasswordMode | null;
export const VncPasswordStorage = React.createContext<Storage>(null);

export function useRememberPassword() {
  const mode = useContext(VncPasswordStorage);
  const [accepted, setAccepted] = useState<Storage>(null);
  const remember = mode !== null && accepted === mode;
  const control = mode ? (
    <label className="checkRow">
      <input type="checkbox" checked={remember} onChange={event => setAccepted(event.target.checked ? mode : null)} />
      {mode === "keychain" ? "Remember password with Keychain encryption" : "Remember password on this Mac without encryption"}
    </label>
  ) : (
    <div className="hint">Password for this connection only. Check secure storage in Settings to remember passwords.</div>
  );
  return { remember, rememberWith: remember ? mode : null, control, reset: () => setAccepted(null) };
}
