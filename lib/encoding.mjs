// Hardening P7: text that crosses a process boundary arrives intact.
//
// 1. A CLI's stdout/stderr arrive in chunks cut at arbitrary BYTE positions.
//    Decoding each chunk on its own (chunk.toString("utf8")) turns a Japanese
//    character split across two chunks into two U+FFFD replacement marks.
//    utf8Collector keeps one StringDecoder per stream, so a split character
//    is completed by the next chunk, and end() flushes what is left when the
//    stream closes (an incomplete tail becomes one U+FFFD, never silence).
// 2. Windows PowerShell 5.1 writes to a pipe in the console's OEM code page
//    (CP932 on Japanese Windows), not UTF-8, so a folder path such as
//    C:\Users\つよし\作業 would come back garbled. PS_UTF8_PREAMBLE switches
//    its output to UTF-8 before anything is written.
import { StringDecoder } from "node:string_decoder";

export function utf8Collector() {
  const decoder = new StringDecoder("utf8");
  return {
    write: (chunk) => (typeof chunk === "string" ? chunk : decoder.write(chunk)),
    end: () => decoder.end(),
  };
}

export const PS_UTF8_PREAMBLE =
  "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false\n" +
  "$OutputEncoding = New-Object System.Text.UTF8Encoding $false\n";
