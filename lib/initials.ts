/**
 * Two letters for a person: the first and last word of their name, or the
 * start of whatever names them when that is one word (or an email address).
 */
export function initials(name: string, fallback = ''): string {
  const words = name.trim().split(/\s+/).filter(Boolean)
  return (words.length >= 2 ? words[0][0] + words[words.length - 1][0] : (words[0] ?? fallback).slice(0, 2)).toUpperCase()
}
