import { defineDocs } from 'fumadocs-mdx/macro';
import { loader } from 'fumadocs-core/source';

export const docs = defineDocs({
  // Contract: search depends on each compiled MDX module exporting
  // `structuredData` so `createFromSource` can build the index at build time
  // (no runtime filesystem reads). Under fumadocs-mdx@16 the Macro API
  // emits that export automatically via async collections.
  dir: 'content/docs',
});

export const source = loader(docs.toFumadocsSource(), {
  // Docs are served at the root of the dedicated docs subdomain
  // (docs.agentafk.com), so page URLs are root-relative (/quickstart, not
  // /docs/quickstart). The route lives in the app/(docs) route group, which
  // is invisible in the URL.
  baseUrl: '/',
});
