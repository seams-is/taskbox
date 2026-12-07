// One atomic swap of two folders on the same volume: renamex_np with RENAME_SWAP. Either both names point at
// their new folders or neither does, so a power cut never leaves Taskbox.app without its Contents.
import { dlopen, FFIType, ptr, read } from "bun:ffi";

const RENAME_SWAP = 0x2;
type Lib = { symbols: { renamex_np(a: number, b: number, flags: number): number; __error(): number } };
let lib: Lib | undefined;

const cstr = (s: string) => ptr(Buffer.from(`${s}\0`));

export function swapFolders(a: string, b: string): void {
  lib ??= dlopen("/usr/lib/libSystem.B.dylib", {
    renamex_np: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    __error: { args: [], returns: FFIType.ptr },
  }) as unknown as Lib;
  if (lib.symbols.renamex_np(cstr(a), cstr(b), RENAME_SWAP) === 0) return;
  const errno = read.i32(lib.symbols.__error() as never, 0);
  throw new Error(`macOS refused to swap ${a} and ${b} (errno ${errno})`);
}
