import type { editor } from "monaco-editor";

// The same URI may be reopened in a new panel while an SSH write is still
// pending. Serialize across remounts and keep different files independent.
const pending = new Map<string, Promise<void>>();

export function queueEditorWrite(
  model: editor.ITextModel,
  currentModel: () => editor.ITextModel | null,
  write: (snapshot: {
    contents: string;
    isCurrentModel: () => boolean;
    isCurrentRevision: () => boolean;
  }) => Promise<void>,
): Promise<void> {
  const key = model.uri.toString();
  const version = model.getVersionId();
  const contents = model.getValue();
  const isCurrentModel = () => !model.isDisposed() && currentModel() === model;
  const isCurrentRevision = () => isCurrentModel() && model.getVersionId() === version;
  const previous = pending.get(key) ?? Promise.resolve();
  const save = previous.catch(() => {}).then(async () => {
    if (isCurrentModel()) await write({ contents, isCurrentModel, isCurrentRevision });
  }).finally(() => {
    if (pending.get(key) === save) pending.delete(key);
  });
  pending.set(key, save);
  return save;
}
