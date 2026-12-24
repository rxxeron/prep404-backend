// How one learner may see another.
/** "Nusrat Jahan" → "Nusrat J."; empty → "Learner". */
export function publicName(full: string | null | undefined) {
  const parts = (full ?? '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return 'Learner';
  const first = parts[0].slice(0, 20);
  return parts.length > 1 ? `${first} ${parts.at(-1)![0].toUpperCase()}.` : first;
}
