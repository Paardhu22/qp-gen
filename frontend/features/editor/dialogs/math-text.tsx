"use client";

import * as React from "react";
import katex from "katex";

/** Text with `\( … \)` and `\[ … \]` maths typeset, for previews in dialogs. */
export function MathText({ text }: { text: string }) {
  const parts = React.useMemo(() => text.split(/(\\\([\s\S]+?\\\)|\\\[[\s\S]+?\\\])/g), [text]);
  return (
    <>
      {parts.map((part, i) => {
        const display = part.startsWith("\\[");
        if (part.startsWith("\\(") || display) {
          const latex = part.slice(2, -2).trim();
          return (
            <span
              key={i}
              dangerouslySetInnerHTML={{ __html: katex.renderToString(latex, { displayMode: display, throwOnError: false }) }}
            />
          );
        }
        return <React.Fragment key={i}>{part}</React.Fragment>;
      })}
    </>
  );
}
