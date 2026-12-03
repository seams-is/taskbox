// The configured service account's name, for the lines a person reads: "as ci, type taskbox start" on a box whose accounts.service is ci. Set once by the CLI when the box's names are read (cli.ts); until then the role is named.
import { common } from "./copy/index.ts";

let service: string | undefined;

export function setServiceName(name: string | undefined): void {
  service = name;
}

export function serviceName(): string {
  return service ?? common.theServiceAccount;
}
