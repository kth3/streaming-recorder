// Mirrors Chrome's check for download and folder file names (base::i18n::IsFilenameLegal): no control, format or
// non-characters anywhere, and no whitespace, '.' or '~' at either end. OPFS accepts more, so a name that passed
// the internal merge could otherwise fail every export and every retry.
const ends=/^[\p{White_Space}.~]+|[\p{White_Space}.~]+$/gu;
function cleanChar(char) {
  const code=char.codePointAt(0);
  if(/\p{Cf}/u.test(char))return '';
  if(/\p{Cc}/u.test(char)||/[\\/:*?"<>|]/.test(char)||(code>=0xfdd0&&code<=0xfdef)||(code&0xfffe)===0xfffe)return ' ';
  return char;
}
function clean(text) {
  return Array.from(String(text||'').normalize('NFC')).map(cleanChar).join('').replace(/\s+/g,' ').replace(ends,'');
}

export function recordingName(title,createdAt,index,format) {
  const chars=Array.from(clean(title)),encoder=new TextEncoder();
  while(encoder.encode(chars.join('')).length>150)chars.pop();
  const titlePart=chars.join('').replace(ends,'')||'recording';
  return titlePart+'-'+createdAt.replace(/[:.]/g,'-')+(index?'-part-'+(index+1):'')+'.'+format;
}

// Internal outputs from older versions may carry names Chrome refuses; clean them at export time.
export function exportName(name) {
  const match=/^(.*?)(\.(?:mp4|mkv))$/i.exec(String(name||''));
  return (match&&clean(match[1])||'recording')+(match?match[2]:'.mp4');
}

// Last resort when the platform still refuses a name: keep only the start time and part number.
export function fallbackName(name) {
  const match=/-(\d{4}-\d\d-\d\dT[\d-]+Z(?:-part-\d+)?)\.(mp4|mkv)$/i.exec(String(name||''));
  return match?'recording-'+match[1]+'.'+match[2]:'recording.'+(/\.mkv$/i.test(String(name))?'mkv':'mp4');
}
