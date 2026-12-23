const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const notFound = error => error?.name === 'NotFoundError';
const safeName = name => typeof name === 'string' && name.length > 0 && name !== '.' && name !== '..' && !/[\\/\0]/.test(name);

async function jsonFile(directory, name) {
  try { return JSON.parse(await (await (await directory.getFileHandle(name)).getFile()).text()); }
  catch (error) { if (notFound(error) || error instanceof SyntaxError) return null; throw error; }
}

async function bytesIn(directory) {
  let bytes = 0;
  for await (const [, handle] of directory.entries()) {
    if (handle.kind === 'directory') bytes += await bytesIn(handle);
    else bytes += (await handle.getFile()).size;
  }
  return bytes;
}

function validState(state, id) {
  return state?.id === id && Array.isArray(state.outputs) && state.outputs.every(output => safeName(output?.name) && /\.(mp4|mkv)$/i.test(output.name)) && new Set(state.outputs.map(output=>output.name)).size===state.outputs.length;
}

async function outputFiles(directory, state) {
  const output = [];
  for (const entry of state.outputs) {
    try { output.push({ name: entry.name, size: (await (await directory.getFileHandle(entry.name)).getFile()).size }); }
    catch (error) { if (notFound(error)) output.push({ name: entry.name, size: 0 }); else throw error; }
  }
  return output;
}

export async function inventory(root) {
  const result = [];
  for await (const [id, directory] of root.entries()) {
    if (directory.kind !== 'directory' || !uuid.test(id)) continue;
    const state = await jsonFile(directory, 'state.json') ?? await jsonFile(directory, 'state.next.json');
    const valid = validState(state, id);
    const outputs = valid ? await outputFiles(directory, state) : [];
    result.push({
      id,
      title: valid && typeof state.title === 'string' ? state.title : '',
      createdAt: valid && typeof state.createdAt === 'string' ? state.createdAt : '',
      status: valid && typeof state.status === 'string' ? state.status : 'unknown',
      bytes: await bytesIn(directory),
      outputs
    });
  }
  return result;
}

async function appendHistory(root, entry) {
  const handle = await root.getFileHandle('cleanup-history.jsonl', { create: true });
  const file = await handle.getFile(), previous = await file.text(), line = JSON.stringify(entry) + '\n';
  const writable = await handle.createWritable({ keepExistingData: true });
  try { await writable.seek(file.size); await writable.write(line); await writable.close(); }
  catch (error) { try { await writable.abort(); } catch {} throw error; }
  if (await (await handle.getFile()).text() !== previous + line) throw new Error('Cleanup history readback failed.');
}

export async function cleanupSaved(root, id, { activeId,manual=false } = {}) {
  if (!uuid.test(id)) throw new Error('Invalid recording id.');
  if (id === activeId) throw new Error('Cannot remove active recording.');
  if(manual!==true)throw new Error('Manual permanent deletion confirmation required.');
  let directory;
  try { directory = await root.getDirectoryHandle(id); }
  catch (error) { if (notFound(error)) return { id, alreadyRemoved: true, bytes: 0 }; throw error; }
  const bytes = await bytesIn(directory);
  try {
    await appendHistory(root, { id, phase: 'pending', at: new Date().toISOString(), bytes });
    await root.removeEntry(id, { recursive: true });
    try { await root.getDirectoryHandle(id); throw new Error('Recording directory still exists after removal.'); }
    catch (error) { if (!notFound(error)) throw error; }
    await appendHistory(root, { id, phase: 'complete', at: new Date().toISOString(), bytes });
    return { id, alreadyRemoved: false, bytes };
  } catch (error) {
    try { await appendHistory(root, { id, phase: 'terminal_failure', at: new Date().toISOString(), error: String(error?.message || error).slice(0, 500) }); }
    catch (logError) { throw new Error(`${error?.message || error} / failure journal write failed: ${logError?.message || logError}`); }
    throw error;
  }
}
