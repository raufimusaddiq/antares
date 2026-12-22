/** What is shown when a block cannot be rendered: one plain sentence and its source, collapsed and inert. No OpenUI import, so it is in the main bundle. */
export function SourceFallback({ source, why }: { source: string; why: string }) {
  const sentence =
    why === "made by an earlier version of rich replies"
      ? "This reply uses an earlier version of rich replies."
      : why === "could not load"
        ? "This reply could not load."
        : why === "incomplete"
          ? "This reply was cut off."
          : "This reply could not be displayed.";
  return (
    <div className="ou-fallback">
      <p className="label">{sentence}</p>
      <details className="ou-note">
        <summary>Source</summary>
        <pre className="plain">
          <code>{source}</code>
        </pre>
      </details>
    </div>
  );
}
