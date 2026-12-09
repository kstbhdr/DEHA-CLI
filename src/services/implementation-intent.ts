/** Classifies /smart requests only. No discovery counters, tool restrictions or automatic halts. */
export function requiresImplementation(request: string): boolean {
  if (/\b(?:read.only|review.only|analysis.only|no code changes|do not (?:edit|modify|write) (?:any )?files)\b|(?:sadece|yalnızca)\s+(?:incele|oku|analiz)/i.test(request)) return false;
  return /\b(?:implement(?:ation)?|build|fix|refactor|create[^\n.]{0,70}(?:file|interface|benchmark))\b|kod\s+(?:yaz|olu[sş]tur)|(?:uygula|d[uü]zelt|geli[sş]tir)/i.test(request);
}
