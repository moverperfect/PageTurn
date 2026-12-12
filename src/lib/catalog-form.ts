/** Retain only edits to the fields shown, leaving unrelated concurrent changes intact. */
export function changedFields(data: FormData, original: Record<string, string>) {
  const changes: Record<string, string> = {};
  for (const field of Object.keys(original)) {
    const value = data.get(field);
    if (typeof value === 'string' && value !== data.get(`original-${field}`)) {
      changes[field] = value;
    }
  }
  return changes;
}
