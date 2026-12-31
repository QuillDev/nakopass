// A private Wasm instance per import. Blood keeps the codes until confirmation.
export async function openScanner() {
  const decoder = new TextDecoder();
  let reply;
  const { instance } = await WebAssembly.instantiateStreaming(fetch("blood/scanner.wasm"), {
    env: {
      scan_reply(ptr, length) {
        reply = decoder.decode(new Uint8Array(wasm.memory.buffer, ptr >>> 0, length));
      },
    },
  });
  const wasm = instance.exports;
  wasm.__wasm_call_ctors();
  const id = wasm.scan_open();
  return {
    read({ data, width, height }) {
      try {
        const ptr = wasm.blood_alloc(data.length, 16) >>> 0;
        if (!ptr) throw new Error("Camera frame too large");
        new Uint8Array(wasm.memory.buffer, ptr, data.length).set(data);
        const status = wasm.scan_frame(id, ptr, data.length, width, height);
        new Uint8Array(wasm.memory.buffer, ptr, data.length).fill(0);
        wasm.blood_free(ptr, data.length);
        if (status === 0) return null;
        if (status === 1) return { invalid: true };
        return JSON.parse(reply);
      } finally {
        reply = undefined;
        data.fill(0);
      }
    },
    payload() {
      try {
        wasm.scan_import(id);
        return reply;
      } finally {
        reply = undefined;
      }
    },
    close() {
      new Uint8Array(wasm.memory.buffer).fill(0);
    },
  };
}
