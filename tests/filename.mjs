import assert from 'node:assert/strict';
import {recordingName,exportName,fallbackName} from '../filename.mjs';
// Port of Chromium base::i18n::IsFilenameLegal (file_util_icu.cc): illegal_anywhere_ = ["*/:<>?\\|] + Cc + Cf +
// non-characters, illegal_at_ends_ = White_Space + '.' + '~'. chrome.downloads.download and File System Access use it.
const legal=name=>{const chars=Array.from(name);return chars.every(c=>{const code=c.codePointAt(0);return !/[\p{Cc}\p{Cf}"*/:<>?\\|]/u.test(c)&&!(code>=0xfdd0&&code<=0xfdef)&&(code&0xfffe)!==0xfffe;})&&!/^[\p{White_Space}.~]/u.test(name)&&!/[\p{White_Space}.~]$/u.test(name);};
const at='2026-11-28T10:11:12.345Z';
const titles=['가족 👨‍👩‍👧 브이로그','‏ שלום abc','~ Lofi mix ~','soft­hyphen','zero​width','BOM﻿title','tag \u{E0067}\u{E0062}flag','‮rtl override','a﷐b','x\u{1FFFE}y','tab\tand\nnewline','dots...','  .~ ','',null,'일반 제목 - YouTube','a/b:c*d?e"f<g>h|i','　wide space　'];
for(const title of titles){
  for(const index of [0,1])for(const format of ['mp4','mkv']){const name=recordingName(title,at,index,format);assert(legal(name),`${JSON.stringify(title)} -> ${JSON.stringify(name)} must pass Chrome's filename check`);}
}
assert.equal(recordingName('일반 제목 - YouTube',at,0,'mp4'),'일반 제목 - YouTube-2026-11-28T10-11-12-345Z.mp4','ordinary titles are unchanged');
assert.equal(recordingName('가족 👨‍👩‍👧 브이로그',at,0,'mp4'),'가족 👨👩👧 브이로그-2026-11-28T10-11-12-345Z.mp4','joiners are removed, emoji stay');
assert.equal(recordingName('~ Lofi mix ~',at,1,'mp4'),'Lofi mix-2026-11-28T10-11-12-345Z-part-2.mp4');
assert.equal(recordingName('  .~ ',at,0,'mp4'),'recording-2026-11-28T10-11-12-345Z.mp4');
assert(new TextEncoder().encode(recordingName('가'.repeat(200),at,0,'mp4').split('-2026')[0]).length<=150,'title part stays within 150 bytes');
// Names already stored by older versions are cleaned at export time.
for(const stored of ['가족 👨‍👩‍👧 브이로그-2026-11-28T10-11-12-345Z.mp4','~ Lofi-2026-11-28T10-11-12-345Z-part-2.mkv','zero​width-x.mp4','.mp4','weird'])assert(legal(exportName(stored)),`${JSON.stringify(stored)} -> ${JSON.stringify(exportName(stored))}`);
assert.equal(exportName('가족 👨‍👩‍👧-2026-11-28T10-11-12-345Z.mkv'),'가족 👨👩👧-2026-11-28T10-11-12-345Z.mkv');
assert.equal(fallbackName('가족-2026-11-28T10-11-12-345Z-part-2.mkv'),'recording-2026-11-28T10-11-12-345Z-part-2.mkv');
assert.equal(fallbackName('odd name.mp4'),'recording.mp4');
for(const name of ['x-2026-11-28T10-11-12-345Z.mp4','odd'])assert(legal(fallbackName(name)));
console.log('PASS: recording, export and fallback names pass Chrome filename rules (format chars, joiners, bidi, non-characters, ~ and whitespace ends, byte limit)');
