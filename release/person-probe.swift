// The approval-key probe for selftest-person.sh: Workshop.app's own PersonKey.swift, run as the logged-in user
// of a Mac. ensure: make the key, print its public line. sign: ask for the person (Touch ID, or the password
// where there is none), sign stdin, print the signature.
import Foundation

let args = CommandLine.arguments
do {
  switch args.count > 1 ? args[1] : "" {
  case "ensure": print(try PersonKey.ensure().line)
  case "sign":
    let text = String(decoding: FileHandle.standardInput.readDataToEndOfFile(), as: UTF8.self)
    print(try PersonKey.sign(text, reason: "remove Workshop from this Mac (the Workshop self-test)"), terminator: "")
  default:
    FileHandle.standardError.write(Data("usage: person-probe ensure|sign\n".utf8))
    exit(2)
  }
} catch let f as PersonKey.Failure {
  FileHandle.standardError.write(Data("failed: \(f.why)\n".utf8))
  exit(1)
} catch {
  FileHandle.standardError.write(Data("failed: \(error)\n".utf8))
  exit(1)
}
