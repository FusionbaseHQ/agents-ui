type Selection = {
  activeProjectId: string;
  activeSessionByProject: Record<string, string>;
};

type Version = { writer: string; revision: number };

const isSelection = (key: string) => key === "activeProjectId" || key === "activeSessionByProject";

// React replaces each changed collection, and the persisted session array
// keeps its identity until a persistable field changes. Don't retain a second
// copy of any of these objects, including saved credentials.
function bodyOf(snapshot: Selection) {
  const values = new Map<string, unknown>();
  for (const [key, value] of Object.entries(snapshot)) {
    if (isSelection(key)) continue;
    values.set(key, value && typeof value === "object" ? new WeakRef(value) : value);
  }
  return values;
}

function unchanged(base: Map<string, unknown>, snapshot: Selection): boolean {
  let count = 0;
  for (const [key, value] of Object.entries(snapshot)) {
    if (isSelection(key)) continue;
    const previous = base.get(key);
    if (previous instanceof WeakRef) {
      if (!value || previous.deref() !== value) return false;
    } else if (previous !== value || !base.has(key)) return false;
    count++;
  }
  return count === base.size;
}

// Only debounce-driven saves may use a delta. Shutdown, storage mode changes
// and concurrent writes always send a complete snapshot in one invocation.
export function createWorkspaceWriter<State extends Selection>(
  writer: string,
  save: (request: Version & { state: State }) => Promise<void>,
  select: (request: Version & Selection & { baseRevision: number }) => Promise<boolean>,
) {
  let revision = 0;
  let committed: { revision: number; body: Map<string, unknown> } | undefined;
  const write = async (state: State, allowSelection = false) => {
    const version = { writer, revision: ++revision };
    const base = committed;
    committed = undefined;
    if (allowSelection && base && unchanged(base.body, state)) {
      const updated = await select({
        ...version, baseRevision: base.revision,
        activeProjectId: state.activeProjectId, activeSessionByProject: state.activeSessionByProject,
      });
      if (revision !== version.revision) return;
      if (updated) {
        committed = { revision, body: base.body };
        return;
      }
    }
    await save({ ...version, state });
    if (revision === version.revision && typeof WeakRef !== "undefined") {
      committed = { revision, body: bodyOf(state) };
    }
  };
  // Quit may arrive after the debounce timer has fired but before the
  // backend has synced the file. Wait for the newest revision, including
  // any write that supersedes it while the previous reply is in flight.
  let latest: Promise<void> | undefined;
  const submit = (state: State, allowSelection = false) => {
    latest = write(state, allowSelection);
    return latest;
  };
  return Object.assign(submit, {
    async settled() {
      for (;;) {
        const pending = latest;
        try {
          await pending;
        } catch (error) {
          if (latest === pending) throw error;
        }
        if (latest === pending) return;
      }
    },
  });
}
