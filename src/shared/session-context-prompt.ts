/** Opens the citation guidance in every host context entry, including those of earlier builds. */
export const HOST_CONTEXT_MARKER =
  'When referencing existing local files or folders, use complete paths relative to the session working directory';

/**
 * Tells the model how to cite local files. Every host context entry of a session contains it, so
 * its opening also identifies stale host context entries that an earlier build saved under
 * another key.
 */
export const CITATION_PROMPT =
  HOST_CONTEXT_MARKER +
  ' shown above. Do not use a basename unless the file is directly in that directory, and do not use paths relative to a deeper subdirectory. For locations outside that directory, use absolute paths. File citations are linked only when the exact path exists. Include line ranges when relevant. To cite a function, class, or module, use a Markdown link with the symbol as its label and the verified file path and line as its target, such as [`loss_weights()`](src/loss.py:12). Bare symbols and grouped labels such as `transporter / franka / clip` do not identify a file. Do not invent targets for symbols you have not located. Label hypothetical paths and placeholders as examples and keep them in fenced code blocks, not file links.';
