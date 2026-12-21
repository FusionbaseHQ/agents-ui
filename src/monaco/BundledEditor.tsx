// Load workers and the editor only when a file needs an editable model.
// Keep the full bundled API (including TypeScript services) on both hooks.
import "./monacoEnv";
import Editor, { loader } from "@monaco-editor/react";
import * as monaco from "monaco-editor";
import React from "react";

loader.config({ monaco });

type Props = Omit<React.ComponentProps<typeof Editor>, "beforeMount" | "onMount"> & {
  beforeMount: (instance: typeof monaco) => void;
  onMount: (editor: monaco.editor.IStandaloneCodeEditor, instance: typeof monaco) => void;
};

export default function BundledEditor({ beforeMount, onMount, ...props }: Props) {
  return <Editor {...props} beforeMount={() => beforeMount(monaco)} onMount={editor => onMount(editor, monaco)} />;
}
