/**
 * Give the headings of one answer a proper outline, whatever levels the model
 * chose. Each message sits under an h2 ("You", "Agent"), so its headings start
 * at h3 and never skip a level: "## A / #### B" becomes h3, h4. Screen-reader
 * users navigate by these; the drawn size still follows the original level,
 * kept in `data-level`.
 */
interface HastNode {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

const MESSAGE_LEVEL = 2;

export function rehypeHeadingLevels() {
  return (tree: HastNode): void => {
    /** Original levels of the headings that enclose the current point. */
    const open: number[] = [];
    const visit = (node: HastNode): void => {
      const level = /^h([1-6])$/.exec(node.tagName ?? '')?.[1];
      if (node.type === 'element' && level) {
        const original = Number(level);
        while (open.length > 0 && open[open.length - 1]! >= original) open.pop();
        open.push(original);
        node.tagName = `h${Math.min(MESSAGE_LEVEL + open.length, 6)}`;
        node.properties = { ...node.properties, 'data-level': original };
      }
      node.children?.forEach(visit);
    };
    visit(tree);
  };
}
