async function openDB() {
  return new Promise((resolve,reject)=>{
    const request=indexedDB.open('recorder-preferences',1);
    request.onupgradeneeded=()=>request.result.createObjectStore('settings');
    request.onsuccess=()=>resolve(request.result);
    request.onerror=()=>reject(request.error);
  });
}

export async function preference(value) {
  const db=await openDB();
  try{return await new Promise((resolve,reject)=>{
    const tx=db.transaction('settings',value===undefined?'readonly':'readwrite'),store=tx.objectStore('settings');
    const request=value===undefined?store.get('folder'):store.put(value,'folder');let result;
    request.onsuccess=()=>{result=request.result;};tx.oncomplete=()=>resolve(result);tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error||new Error('설정 트랜잭션이 중단됨.'));
  });}finally{db.close();}
}
