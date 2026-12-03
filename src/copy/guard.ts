// The guard: requests, safety checks, the event log and its logs.
// Every line taskbox prints here lives in this folder. Edit the words; keep the ${...} parts.

export const guard = {
  // Update: the approver key the release names
  approverResetHint: "To change it without the old key, type taskbox key reset approver at the box, then taskbox update.",
  approverPinUnreadable: (reset: string) => `The box's pinned approver key can't be read, so taskbox can't tell whether the release's key is the one the box trusts. Nothing was installed. ${reset}`,
  approverKeyWasCleared: (fingerprint: string) => `taskbox.json names the approver key ${fingerprint}, which was cleared at this box with taskbox key reset approver. Nothing was installed. Make a new key on the controller, and put it in taskbox.json in a PR.`,
  approverKeyChangeRefused: (fingerprint: string, why: string, from: string, reset: string) => `taskbox.json names a new approver key, ${fingerprint}, ${why}. The box keeps ${from}. Nothing was installed. ${reset}`,
  approverChangeNoStatement: "with no statement signed by the old key",
  approverChangeNoBoxId: "and the box's install ID can't be read, so the old key's statement can't be checked",
  approverChangeStatementWrong: (gen: number) => `and the statement beside it doesn't name this box, generation ${gen}, the old key and the new key`,
  approverChangeNotSsh: "and its signature isn't an ssh signature",
  approverChangeSignatureBad: "and the old key's signature on it doesn't check",

  // Update: what the approver key plan shows
  approverPlanFirst: (fingerprint: string) => `Approver key: ${fingerprint}, new. It turns workspaces on and signs every workspace step. Check it is the fingerprint taskbox approver showed on the controller.`,
  approverPlanRotate: (from: string, fingerprint: string) => `Approver key: from ${from} to ${fingerprint}, signed by the old key. Check the new one is the fingerprint taskbox approver showed on the controller: the next question asks for its last 6 characters.`,
  approverPlanOff: (from: string) => `Approver key: taskbox.json names none, so workspaces are off. The box keeps ${from}: taskbox key reset approver clears it.`,
  rotateAsk: "Type the last 6 characters of the new approver key's fingerprint to trust it: ",

  // key trust approver: the box pins an offered key
  approverOfferShape: "an approver offer is one key's base64",
  approverOfferNotOne: "not an offer",
  approverOfferKeyCleared: "That key was cleared at this box with key reset approver, so it is never pinned again. Make a new one.",
  approverOfferPinnedAlready: (fingerprint: string) => `The box pins a key already. ${fingerprint} waits for a rotation from a paired controller.`,
  approverOfferWaiting: (fingerprint: string) => `The box has ${fingerprint}. At the box, as your admin user: taskbox key trust approver. Check its screen shows ${fingerprint} before you type yes.`,
  approverTrustUnreadable: (why: string) => `The box's approvers.json can't be read (${why}), so nothing is pinned over it. Type taskbox key reset approver first.`,
  approverTrustAlreadyPinned: (fingerprints: string) => `This box pins ${fingerprints} already. A new key is rotated in from the controller that holds one, and confirmed here. A lost controller: taskbox key reset approver, then trust again.`,
  approverTrustNoOffer: "No controller has offered its approver key in the last hour. On the controller: taskbox box add, then type this again.",
  approverTrustOffered: (fp: string) => `The key a controller offered this box: ${fp}`,
  approverTrustCheck: "Pin it only if it is the fingerprint your controller shows. It then signs every signed request to this box.",
  approverTrustAsk: "Type yes to pin it: ",
  notPinnedNothingChanged: "Not pinned. Nothing changed.",
  notPinned: (why: string) => `Not pinned: ${why}`,
  approverPinnedEvent: (fp: string) => `Pinned approver key ${fp} at the box.`,

  // key reset approver
  approverResetNonePinned: "No approver key is pinned on this box. Nothing changed.",
  approverResetUnreadable: (why: string) => `The box's approvers.json can't be read (${why}); a reset writes it anew with no key.`,
  approverResetPins: (fps: string) => `This box pins ${fps}.`,
  approverResetWarning: "Clearing them stops every signed request and workspace until a new key is trusted here, and this box never takes these keys again. Clear them when the controller that holds one is lost.",
  approverResetAsk: "Type yes to clear them: ",
  notClearedNothingChanged: "Not cleared. Nothing changed.",
  approverResetCleared: "Cleared approvers.json.",
  notCleared: (why: string) => `Not cleared: ${why}`,
  approverResetOpEnd: "the approver keys were reset at the box",
  approverResetNext: (said: string) => `${said} Next: on the controller, taskbox box add, then taskbox key trust approver here.`,

  // key rotate approver: asked by a paired controller
  approverRotateNeedsNew: "key rotate approver takes --new, the new key's base64",
  approverRotateNotSigned: "The change is signed by a key this box pins.",
  approverRotateNotPinned: (from: string) => `${from} isn't pinned on this box any more.`,
  approverRotateKeyCleared: (fp: string) => `${fp} was cleared at this box with key reset approver, so it is never pinned again.`,
  approverRotatePinnedAlready: (fp: string) => `${fp} is pinned on this box already. Nothing changed.`,
  approverAddNoOffer: (fp: string) => `No controller offered ${fp} to this box in the last hour. On the new controller: taskbox box add, then approve it again.`,
  approverAddFull: "The box pins 3 keys already. Rotate one out first.",
  approverRotateShowsTitle: "Rotate the approver key.",
  approverRotateShowsFrom: (from: string) => `From: ${from}`,
  approverRotateShowsTo: (fp: string) => `To:   ${fp}`,
  approverRotateShowsAsked: "Asked by the controller that holds the old key, signed with it.",
  approverRotateShowsCheck: "Check the new fingerprint is the one your controller shows.",
  approverAddShowsTitle: "Add a second controller's approver key.",
  approverAddShowsNew: (fp: string) => `New:         ${fp}`,
  approverAddShowsApprovedBy: (from: string) => `Approved by: ${from}`,
  approverAddShowsOffered: "Its controller offered it to this box; a paired controller signed it in.",
  approverAddShowsCheck: "Check the new fingerprint is the one the new controller shows.",
  approverChangeBusy: (id: string) => `Another approver key change (${id}) waits for confirm at the box. Answer it there with taskbox confirm, or taskbox op cancel ${id}, then ask again.`,
  approverRotateAskedEvent: (from: string, fp: string) => `A rotation of approver key ${from} to ${fp} waits for confirm at the box.`,
  approverAddAskedEvent: (fp: string, from: string) => `A second approver key ${fp}, approved by ${from}, waits for confirm at the box.`,
  approverChangeUntil: (from: string) => ` Until then the box keeps ${from}.`,
  approverChangeNeedsConfirm: (fp: string, until: string) => `The box waits for confirm: at the box, as your admin user, taskbox confirm, and check it shows ${fp}.${until}`,

  // taskbox confirm: the approver key change is applied
  approverChangeKeyNotApprover: "The change's key isn't an approver key. Nothing was pinned.",
  approverChangeOpEnded: (op: string, state: string) => `Its op ${op} ended (${state}), so nothing was pinned.`,

  // key trust release
  releaseKeysFileNotPlain: (file: string) => `${file} isn't a plain file of at most 4 KB.`,
  releaseKeysFileUnreadable: (file: string) => `${file} can't be read.`,
  releaseKeysNotPinned: (why: string) => `Not pinned: ${why}. The file holds a release key's public line, or a signers file.`,
  releaseKeysIn: "The release keys in that file:",
  releaseKeysCheck: "Pin them only if they are the fingerprints the signing Mac shows. They replace every release key this box pins, and every update is checked against them.",
  releaseKeysAsk: "Type yes to pin them: ",
  releaseKeysPinnedEvent: (noun: string, fps: string) => `Pinned release ${noun} ${fps} at the box.`,
  releaseKeysPinned: (fps: string) => `Pinned ${fps}.`,

  // guardwatch
  guardwatchByItself: "guardwatch runs by itself, as root. Type taskbox check to see the guard's beat.",

  // taskbox policy show
  policyJsonNeedsOwner: "policy show --json needs --owner with your Tailscale login, which the controller passes.",
  policyPrinted: "Printed the policy. Nothing changed.",
  policyAdminGroupUnreadable: (bug: string) => `The admin group can't be read, so no policy is printed: it could accept an admin. ${bug}`,
  policyOwnerRefused: (refuse: string) => `${refuse}. Nothing printed. As your admin user, type taskbox update, and check what it says about that account.`,
  policyAdminUnknown: (name: string, bug: string) => `taskbox can't tell whether ${name} is an admin, so no policy is printed. ${bug}`,
  policyProblem: (message: string) => `${message}. Nothing printed.`,
  policyHeading: "The tailnet policy's entries for this box. Add each one to your policy file in the admin console, in the steps in docs/tailnet-policy.md. Keep what the file already has.",
  policyAnd: " and ",
  policyIsnt: "isn't",
  policyArent: "aren't",
  policyNotYet: (names: string, isnt: string, it: string) => `${names} ${isnt} made yet, so the policy leaves ${it} out. Type this again after taskbox update.`,
  policyLoginHint: "Put your Tailscale login in place of YOUR_LOGIN, or type taskbox policy show --owner <your login>.",

  // approvers.json: what is wrong with it
  approversNotAFile: "it isn't an approvers file taskbox reads",
  approversGenerationBad: "its generation isn't one taskbox reads",
  approversKeysBad: "its keys aren't ones taskbox reads",
  approversKeyNotApprover: "a pinned key isn't an approver key",
  approversKeyFingerprintWrong: "a pinned key's fingerprint isn't its own",
  approversKeyRecordBad: "a pinned key's record isn't one taskbox reads",
  approversKeyTwice: "a key is pinned twice",
  approversClearedBad: "its cleared keys aren't ones taskbox reads",
  approversClearedIsPinned: "a cleared key is pinned",

  // Pinning a key
  approversKeyCleared: (fp: string) => `${fp} was cleared at this box with key reset approver, so it is never pinned again`,
  approversKeyPinnedAlready: (fp: string) => `${fp} is pinned already`,
  approversFirstKeyPinned: "A key is pinned already. A second key is added from a paired controller and confirmed at the box.",
  approversPinned: (fp: string) => `Pinned approver key ${fp}.`,
  approversNoKeyYet: "No key is pinned yet: the first is trusted at the box with key trust approver.",
  approversFull: (KEYS_MAX: number) => `The box pins ${KEYS_MAX} keys already. Remove one first.`,
  approversPinnedBeside: (fp: string, others: number, plural: string) => `Pinned approver key ${fp} beside ${others} other${plural}.`,

  // Rotating and clearing keys
  approversNotPinnedAnyMore: (oldFp: string) => `${oldFp} isn't pinned on this box any more.`,
  approversReplaced: (oldFp: string, fp: string) => `Approver key ${oldFp} was replaced by ${fp}.`,
  approversNoneWasPinned: "No approver key was pinned.",
  approversCleared: (count: number, plural: string, fps: string) => `Cleared ${count} approver key${plural}: ${fps}.`,
  approversReadBack: (back: string) => `the approvers would not read back: ${back}`,

  // Asking the box's guard
  askWaited: (seconds: number) => `${seconds} s`,
  askSpoolProblem: (bad: string) => `The request goes through the box's agent account, and ${bad}.`,
  askNotWritten: (why: string) => `The request couldn't be written: ${why}`,
  askSignedShape: "--signed takes the signed statement and its signature, each base64url, joined by a dot.",
  askWaiting: "Waiting for the box's guard, which takes requests in turn.",
  askSendFromController: "Send it from the controller, which runs it as the box's agent account.",
  askTheSigned: (action: string) => `the signed ${action}`,
  askItsOp: (op: string) => `Its op is ${op}.`,

  // Asking the box's guard: a signed request is refused
  askNonceMoved: "The nonce moved on: fetch the box's new nonce and sign again, once.",
  askSignAgain: "Sign again: a signature works within 5 minutes of the box's clock.",
  askSignWithPinned: "Sign with an approver key this box pins: taskbox key list shows them.",

  // Asking the box's guard: no answer
  askDropped: (first: string, rest: string, id: string, waited: string) => `${first}${rest} (${id}) left the spool with no answer from the guard in ${waited}: the spool may have dropped it in a flood.`,
  askDroppedFix: "taskbox events at the box says whether it applied.",
  askNotRead: (what: string, id: string, waited: string) => `The box's guard hasn't read ${what} (${id}) in ${waited}, so it may be down. Send it again once taskbox check at the box is clean.`,
  askNotReadFix: "taskbox check at the box says why.",

  // Asking for a nonce
  askNonceSubject: "That isn't a subject taskbox has nonces for: box, rules or a workspace's name.",
  askNonceDropped: (waited: string) => `The nonce request left the spool with no answer from the guard in ${waited}.`,
  askNonceNotRead: (waited: string) => `The box's guard hasn't read the nonce request in ${waited}, so it may be down.`,
  askNonceUnreadable: "The guard made the nonce, but nonces.json can't be read.",

  // The request handlers
  handlerActionBad: (action: string) => `a signed handler's action isn't one a statement names: ${action}`,
  handlerSignedTwice: (action: string) => `two signed handlers take ${action}`,
  handlerKindBad: (kind: string) => `a handler's kind isn't a request's: ${kind}`,
  handlerKindOwn: (kind: string) => `${kind} requests are the dispatcher's own`,
  handlerKindTwice: (kind: string) => `two handlers take ${kind} requests`,
  handlerFileEmpty: (file: string) => `src/handlers/${file} exports no handlers`,
  handlersProblem: (why: string) => `The request handlers: ${why}`,

  // A signed request is read
  signedFieldsBad: "a signed request's fields aren't word, action and args",
  signedWordBad: "the signed word isn't one taskbox reads",
  signedActionBad: "the request's action isn't one taskbox reads",
  signedArgsBad: "the request's args aren't JSON taskbox reads",
  nonceFieldBad: "a nonce request's one field is subject",
  nonceSubjectBad: "that isn't a subject taskbox has nonces for",

  // A request is answered
  requestMayFinish: (first: string, rest: string) => `${first}${rest}, and may still finish. taskbox logs at the box says what it did.`,
  requestFailed: (kind: string, id: string) => `The ${kind} request failed on the box. taskbox logs at the box says why (${id}).`,
  requestUnreadable: "The request couldn't be read: it was gone, or not a plain file.",
  requestRefused: (why: string) => `The request was refused: ${why}.`,
  requestNoHandler: (kind: string) => `Nothing on this box takes a ${kind} request.`,
  requestNoSignedHandler: (action: string) => `Nothing on this box takes a signed ${action}.`,
  requestSignedRefused: (action: string, bad: string) => `The signed ${action} was refused: ${bad}.`,
  requestSignedNamesNothing: (action: string) => `The signed ${action} names nothing it acts on.`,
  requestNoInstallId: "The box's install ID can't be read, so no signed request applies.",
  requestApproversUnreadable: (why: string) => `approvers.json can't be read (${why}), so no signature checks against it`,
  nonceNotThisBox: (subject: string) => `${subject} isn't one this box has, so it has no nonce.`,
  nonceNotMade: (subject: string) => `The nonce for ${subject} couldn't be made on the box. taskbox logs at the box says why.`,
  nonceReady: (subject: string) => `The nonce for ${subject} is ready.`,
  answerDone: "Done.",
  answerRefused: "Refused.",

  // An op's child: its reports and files
  reportNotRead: "that report isn't one the guard reads",
  opIdBad: "not an op's id",
  reportsFilled: "its reports filled the 1 MB handoff file, so it was stopped there",
  leaseNeedsExlock: "an op's lease needs macOS's O_EXLOCK",
  leaseHeld: "another child holds this op's lease",
  childEnded: "this op's child has sent its end already",
  notAChild: "this isn't an op's child",

  // An op's job is made and started
  jobNotMade: (why: string) => `its job couldn't be made: ${why}`,
  childIsBun: "an op's child is taskbox's own Bun running a file of taskbox's app, and nothing else",
  childTakesNoArgs: "an op's child takes no arguments: it reads its op's record",
  childNeedsBoot: "an op's child needs this boot's time, so a later guard can tell a restart",
  launchdRefused: "launchd didn't take its job",

  // An op ends without finishing
  opEndRestarted: "the box restarted",
  opEndProcess: "its process ended before it finished",
  opEndDeadline: "it passed its deadline",
  opCancelPoint: "the point where it can be cancelled",
  opPastDeadline: (type: string, point: string) => `The ${type} is past its deadline, and can't be ended now: it is past ${point}.`,

  // The one-shot that boots a job out
  notALabel: "not a launchd label",
  notAOneShot: "not a one-shot's name",
  oneShotDirNotRoots: (dir: string) => `${dir} isn't root's alone, so the one-shot isn't written there`,

  // The event log: what is wrong with an event
  eventIdBad: "its id isn't an event id",
  eventTimeBad: "its time isn't ISO 8601 in UTC",
  eventWriterBad: "its writer isn't the guard or the loop",
  eventTypeNotWritten: (writer: string, type: string) => `${writer} doesn't write ${type} events`,
  eventOpBad: "its op isn't an op id",
  eventSubjectBad: "its subject isn't a short line",
  eventActorBad: "its actor isn't a short line",
  eventTextBad: "its text isn't one printable line",
  eventDataBad: "its data isn't an object",
  eventHoldsSecret: "it holds something shaped like a secret",
  eventNotWritten: (why: string) => `the event wasn't written: ${why}`,
  eventTooBig: "the event wasn't written: it is over 4 KB",
  eventIdMust: "an event's id must be ev_ and a ULID",
  eventLogFileNotPlain: "the event log's file isn't a plain file",
  eventLogFileNotWriters: "the event log's file isn't its writer's",
  eventLogFolderNotFolder: "the event log's folder isn't a folder",
  eventLogFolderNotWritersAlone: "the event log's folder isn't its writer's alone",

  // The admins' record
  adminRecordBad: "not an admin's record",
  adminRecordNotPlain: "the admins' record isn't a plain file",
  adminRecordReadable: "the admins' record can be read by others",

  // Event texts
  refusedDroppedEvent: (dropped: number, per: number) => `${dropped} refused requests were dropped in the minute before, past ${per}.`,
  eventsDroppedEvent: (dropped: number, actor: string) => `${dropped} events from ${actor} were dropped in the minute before.`,
  refusedFloodEvent: (per: number) => `More than ${per} refused requests this minute: the rest are counted, and the count is written when the minute ends.`,
  refusedFloodActorEvent: (limit: number, actor: string) => `More than ${limit} refused requests from ${actor} this minute: the rest are counted.`,
  opStartedEvent: (type: string) => `${type} started.`,
  opEndedWhy: (why: string) => `: ${why}`,
  opEndedEvent: (type: string, word: string, tail: string) => `${type} ${word}${tail}`,
  opProgressText: (text: string) => `, ${text}`,
  opProgressEvent: (type: string, phase: string, progress: string) => `${type}: ${phase}${progress}.`,
  adminActor: (admin: string) => `admin ${admin}`,

  // A flood of refused requests
  refusedNeedsVerified: "a known refusal needs the verifier's Verified",
  refusedOnly: "refused() writes refused requests only",

  // The hooks around a job
  hookHolds: (name: string, hold: string) => `${name}: ${hold}`,
  hookCantCheck: (name: string, why: string) => `${name} couldn't check the start: ${why}`,

  // Ids
  ulidTimeRange: "a ULID's time is out of range",
  ulidNeedsBytes: "a ULID needs 10 random bytes",
  ulidRanOut: "a ULID's random part ran out within one millisecond",

  // nonces.json: what is wrong with it
  noncesNotAFile: "it isn't a nonces file taskbox reads",
  noncesTooMany: "it holds too many subjects",
  noncesNonceBad: "a subject's nonce isn't one taskbox reads",
  noncesNotASubject: "not a subject for a nonce",
  noncesNotThisBox: (subject: string) => `${subject} isn't one this box has, so it has no nonce`,
  noncesReadBack: "the nonces would not read back",

  // The guard's passes
  passesShareName: "two guard passes share a name",
  passesShareOrder: "two guard passes share one order",

  // Spools
  spoolNameBad: "not a spool's name",

  // pending.json: what is wrong with it
  pendingNotObject: "an item isn't an object",
  pendingIdBad: "an item's id isn't one taskbox reads",
  pendingKindBad: "an item's kind isn't one taskbox confirms",
  pendingSubjectBad: "an item's subject or actor isn't a short line",
  pendingLinesBad: "an item's lines aren't ones taskbox shows",
  pendingTimesBad: "an item's times aren't ones taskbox reads",
  pendingOpBad: "an item's op isn't an op id",
  pendingBootBad: "an item's boot or clock isn't one taskbox reads",
  pendingPayloadBig: "an item's payload is too big",
  pendingDigestBad: "an item's digest isn't its own",
  pendingSecret: "an item holds something shaped like a secret",
  pendingNotAFile: "it isn't a pending file taskbox reads",
  pendingIdTwice: "an id is there twice",

  // A change waits for confirm
  pendingNoClock: "The box's clock can't be read now, so nothing can wait for confirm. Ask again in a minute.",
  pendingPayloadNotKept: "The change's payload isn't one taskbox keeps.",
  pendingTooLong: (lines: number, max: number) => `The change takes ${lines} lines to show, and confirm shows at most ${max}, so it can't wait for confirm. Make it smaller.`,
  pendingFull: (max: number) => `${max} changes are waiting or lapsed. Type taskbox confirm at the box, or wait a minute for the lapsed ones to go.`,
  pendingNothingWaits: "Nothing with that id waits for confirm.",
  pendingLapsed: "That change waited 24 hours and lapsed. Ask for it again from the controller.",
  pendingReadBack: (back: string) => `the pending changes would not read back: ${back}`,

  // A root-owned file: what is wrong with it
  fileNotOpened: "it can't be opened as a plain file",
  fileNotPlain: "it isn't a plain file",
  fileManyNames: "it has more than one name",
  fileNotWriters: "it isn't its writer's",
  fileOthersWrite: "others can write it",
  fileTooBig: "it is too big",
  fileNotUtf8: "it isn't UTF-8",
  fileUnreadable: "it can't be read",
  lockKeyNotTaken: (key: string) => `the key ${key} isn't taken`,
  lockOneAtATime: (held: string, key: string) => `one lock at a time: ${held} is held by this change, so ${key} can't be taken`,
  fileCantRead: (path: string, why: string) => `${path} can't be read: ${why}`,
  fileNotParsed: "it doesn't parse",

  // Rows
  rowNoPlace: (name: string) => `the row ${name} has no place`,
  rowTwice: (place: string, name: string) => `two rows in ${place} are named ${name}`,
  rowPlaceTwice: (place: string, order: number) => `two rows in ${place} have the place ${order}`,

  // A signed request: the nonce moved
  signedNonceMoved: "The statement's nonce isn't the box's current one: another signed request applied first.",

  // An op's record: what is wrong with it
  opNotObject: "it isn't an object",
  opVersionBad: "its version isn't one taskbox reads",
  opVersionNewer: (version: unknown) => `it is version ${version}, from a newer taskbox`,
  opRecordIdBad: "its id isn't an op id",
  opTypeBad: "its type isn't one taskbox reads",
  opStateBad: "its state isn't one taskbox reads",
  opPhaseBad: "its phase isn't one taskbox reads",
  opParamsBad: "its params aren't an object",
  opTimesBad: "its times aren't ones taskbox reads",
  opCancellableBad: "its cancellable isn't true or false",
  opPointBad: "its point of no return isn't a phase",
  opPhasesBad: "its phases aren't ones taskbox reads",
  opProgressBad: "its progress isn't one taskbox reads",
  opResultBad: "its result isn't an object",
  opWhyBad: "its why isn't a short line",
  opEndBad: "its state and end time disagree",
  opSeqBad: "its place in write order isn't one taskbox reads",
  opParamsShape: "an op's params are an object of JSON values, with no key that reaches a prototype",
  opParamsObject: "an op's params are an object of JSON values",
  opParamsNoSecret: "an op's params never hold a secret",
  opTypeNamesPhases: "an op type names its phases",
  opPointIsPhase: "an op's point of no return is one of its phases",
  opNotWritten: (why: string) => `the op isn't one taskbox writes: ${why}`,
  opFolderNotFolder: (dir: string) => `${dir} isn't a folder`,
  opNotWrittenWhy: (why: string) => `the op wasn't written: ${why}`,
  opTooBig: "the op wasn't written: it is too big",
  opFileNotId: "it isn't an op id",
  opFileIdMismatch: "its id isn't its file's",

  // Starting an op
  opRunningOtherSettings: (type: string, id: string) => `A ${type} (${id}) is running with other settings. taskbox op show ${id} -w follows it.`,
  opRunningOther: (type: string, id: string) => `A ${type} (${id}) is running, and the two never run together. taskbox op show ${id} -w follows it.`,

  // Moving an op along
  opEnded: (id: string) => `${id} has ended`,
  opNotAPhase: (phase: string, type: string) => `${phase} isn't one of ${type}'s phases`,
  opNoGoingBack: (type: string, from: string, to: string) => `${type} doesn't go back from ${from} to ${to}`,

  // Cancelling an op
  opCanOnlyFinish: "It can only finish.",
  opCantCancel: (type: string, wayBack: string) => `A ${type} can't be cancelled. ${wayBack}`,
  opPastPoint: (type: string, point: string | null, wayBack: string) => `The ${type} is past ${point}, so it can't be cancelled. ${wayBack}`,
  opCancelledBy: (actor: string) => `cancelled by ${actor}`,

  // A signed statement: what is wrong with it
  statementArgsBad: "a statement's args are an object of JSON values",
  statementNotRead: "that statement isn't one the box reads",
  fingerprintBad: "not a key's fingerprint",
  signerActor: (fingerprint: string) => `approver (signed, key ${fingerprint})`,
  principalBad: "not a principal's name",

  // A signed statement: why it is refused
  statementNoKeyPinned: "No approver key is pinned on this box yet. Type taskbox key trust approver at the box.",
  statementSignedNotRead: "The signed request isn't one taskbox reads.",
  statementNotReadBox: "The statement isn't one taskbox reads.",
  statementOtherBox: "The statement is for another box.",
  statementClock: "The statement is more than 5 minutes from the box's clock.",
  statementNotThisCommand: (action: string, subject: string) => `The statement signs ${action} for ${subject}, which isn't this command.`,
  statementArgsNotCommands: "The statement's arguments aren't this command's.",
  statementNotSigned: "The statement isn't signed by an approver key this box pins, with its holder present.",

  // The spool: what is wrong with it
  spoolWhoseAgent: "the agent account",
  spoolParentNotRoots: (dir: string) => `${dir} isn't root's alone`,
  spoolParentMissing: (dir: string) => `${dir} is missing`,
  spoolMissing: "the spool is missing",
  spoolNotFolder: "the spool isn't a folder",
  spoolNotWhose: (whose: string) => `the spool isn't ${whose}'s`,
  spoolNotMode700: "the spool isn't mode 700",
  spoolClosed: (why: string) => `${why}, so the spool is closed`,

  // A request in the spool: what is wrong with it
  requestFileNameBad: "the file isn't named as a request",
  requestNotPlain: "the request isn't a plain file",
  requestNotUsers: "the request isn't the spool's user's",
  requestOver4K: "the request is over 4 KB",
  requestNotUtf8: "the request isn't UTF-8",
  requestNotParsed: "the request doesn't parse",
  requestFieldsBad: "the request's fields aren't v, id, at, kind and body",
  requestVersionBad: "the request's version isn't one taskbox reads",
  requestIdBad: "the request's id isn't its file's",
  requestKindBad: "the request's kind isn't its file's",
  requestTimeBad: "the request's time isn't one taskbox reads",
  requestStale: "the request is more than 2 minutes old, or from the future",
  requestBodyBad: "the request's body isn't an object",
  requestIdNot: "not a request's id",
  outcomeNotRead: "it isn't an outcome taskbox reads",
  outcomesNotRoots711: (dir: string) => `${dir} isn't root's at 711`,
  outcomeNotOneWritten: "that outcome isn't one taskbox writes",

  // The guard: pf
  pfNotUtun: (tun: string) => `not a utun name: ${tun}`,
  pfRulesUnread: "pf's rules could not be read",
  pfNoAnchors: "pf's main rules don't include macOS's com.apple anchors",
  pfNotLoaded: (stderr: string) => `the pf rules didn't load: ${stderr}`,
  pfReadBackDiffers: "the pf rules read back differently from the ones loaded",
  pfNotOn: "pf could not be turned on",
  pfDropsExceptTailscale: (port: number, tun: string) => `pf drops port ${port} everywhere but Tailscale's ${tun}`,
  pfElsewhere: (tun: string) => `Tailscale is on another interface than ${tun}`,
  pfNotUp: (tun: string) => `Tailscale isn't up on ${tun}`,
  pfDropsEverywhere: (port: number, cause: string) => `pf drops port ${port} everywhere. ${cause}, so Screen Sharing reaches nowhere`,

  // The guard: root's folders
  opsFolderNotMade: (why: string) => `root's ops folder can't be made: ${why}`,

  // guardwatch: what it checks
  beatOutOfShape: "out of shape",
  guardWhat: "the guard",
  brokerWhat: "the key broker",
  beatNoClock: "this boot's clock can't be read",
  beatNoneSinceBoot: "it hasn't written a beat since the box started",
  beatNone: "it has written no beat",

  // polls.json
  pollsNotFile: "not polls.json",
  pollNotRead: "a poll taskbox doesn't read",
  pollNamesController: "A poll names its controller's id, 16 hex.",
  pollKept: "Poll kept.",

  // Op types
  opTypesShareFile: "two files declare one op type",
  opTypeNotDeclared: (type: string) => `the ${type} op type isn't declared in src/optypes`,

  // The accounts pass
  serviceAccountMissing: (name: string) => `The service account ${name} isn't on this Mac, so the loop can't run. As your admin user, type taskbox update.`,

  // The agent spool
  agentAccountNotRecorded: "the agent account isn't the one accounts.json records, so the agent spool is closed",
  requestNoWord: "no word",
  agentSpoolAccount: "agent account",

  // The approver key pin
  pinNotApproverKey: "not an approver key",
  pinNotGeneration: "not a generation",

  // Check rows: the loop's clock
  clockRead: "the loop reads the box's monotonic clock",
  clockSince: (since: string) => ` since ${since} UTC`,
  clockUnreadable: (since: string) => `the loop can't read the box's monotonic clock${since}, so a job's ceilings wait until it reads again. sysctl kern.monotonicclock_usecs shows it`,
  clockRow: "Loop clock",

  // Check rows: the guard's passes
  passesRecordUnreadable: "the guard's record can't be read; the Screen Sharing guard row says why",
  passesAllRun: "every guard pass runs",
  passesFailing: (bad: string) => bad,
  passesFixAgent: (agent: string) => `At the box, as your admin user, type taskbox update, and type ${agent} if it asks for the agent.`,
  passesFixKeeping: "At the box, as your admin user, type taskbox logs --from guard --grep keeping, and do what its last line says.",
  passesFixOther: (pass: string) => `At the box, as your admin user, type taskbox logs --from guard --grep "${pass} pass", then taskbox update.`,
  passesRow: "Guard passes",

  // taskbox diagnose
  diagnoseNeedsAdmin: "taskbox diagnose at the box is an admin's: type it as your admin user. From the controller it is signed.",
  diagnoseWrote: (dir: string) => `Wrote the box's diagnose bundle to ${dir}`,
  diagnoseNotLeft: "the guard answered, but its diagnose bundle wasn't there to read. Type taskbox diagnose again.",
  diagnoseArgs: "diagnose takes --hours N only, from 1 to 168",
  diagnoseNoAgent: "the agent account isn't the one accounts.json records, so the bundle has no reader. At the box, as your admin user, type taskbox update.",
  diagnoseFolderNotRoots: (dir: string) => `${dir} isn't root's folder, so no bundle was left there. At the box, as your admin user, type taskbox update.`,
  diagnoseReady: "The diagnose bundle is ready.",

  // Check rows: op deadlines
  deadlineOp: (type: string, id: string) => `the ${type} ${id}`,
  deadlinesNoClock: (ops: string) => `the box's monotonic clock couldn't be read, so the deadline of ${ops} isn't counted yet`,
  deadlinesNone: "no op is past its deadline",
  deadlinesPast: (ops: string) => `${ops} is past its deadline and can't be ended now. taskbox op show follows it; it ends by itself or at a restart`,
  deadlinesRow: "Op deadlines",

  // taskbox policy show: what is wrong with the inputs
  tempAdminShape: "the temporary admin SSH names one person's Tailscale login and one admin user",
  tempAdminHasRole: (user: string) => `${user} has a taskbox role, so it can't have temporary admin SSH`,
  tempAdminOwnLogin: "the temporary admin SSH names your own login, which every device you sign in shares, the controller and its agents among them: name the person's own login",
  policyPersonAccount: "a person's account",
  policyRoleAccount: (role: string) => `the ${role} account`,
  policyAdminInRole: (name: string, what: string) => `${name} is an admin, so it can't be ${what}; make it a standard user, or name another account`,
  policyAdminIsWorkspace: (name: string) => `${name} is an admin, so it can't be the workspace account; make it a standard user`,
  policyNotATag: (tag: string) => `${tag} isn't a tag: tag: then lowercase letters, digits and '-'`,
  policyInstallIdBad: "an install ID is letters, digits, '_' and '-'",
  policyTagShared: (ids: string, tag: string) => `${ids} share ${tag}, so Tailscale would give each of them the others' SSH rules. Give each box a tag of its own in tailnetTag.`,
  policyStillNamesPlaceholders: "the policy still names YOUR_LOGIN or ADMIN, so it can't be answered: give --owner, and read the admin group",

  // taskbox policy show: what to add
  policyAddTagOwners: 'In "tagOwners" (the install asked for this before the box signed in; add it only if it isn\'t there):',
  policyInKeyAdd: (key: string) => `In "${key}", add:`,
  policyInTagOwners: 'In "tagOwners":',
  policyInKey: (key: string) => `In "${key}":`,

  // taskbox policy show: a pasted policy is checked
  policyAnswerNotObject: "the answer isn't an object",
  policyAnswerInstallId: "the paired install ID isn't one",
  policyAnswerOtherBox: "the answer names another box's install ID",
  policyAnswerLogin: "the controller's login isn't a Tailscale login",
  policyTagNotTaskbox: "its tag isn't a taskbox tag",
  policyTagNotOwned: "its tag isn't owned by your login",
  policyNamesPlaceholders: "it still names YOUR_LOGIN or ADMIN",
  policyKeyNotList: (key: string) => `its ${key} aren't a list`,
  policyRuleNotObject: (key: string) => `a rule in ${key} isn't an object`,
  policyRuleKey: (key: string) => `a rule in ${key} has a key taskbox doesn't write`,
  policyRuleValue: (key: string) => `a rule in ${key} has a value taskbox doesn't write`,
  policyRuleReaches: (key: string, tag: string) => `a rule in ${key} reaches more than ${tag}`,
  policyRuleSshAny: "an SSH rule lets in root or any user",
  policyRuleFrom: (key: string) => `a rule in ${key} comes from more than people`,
  policyTestAccepts: (tag: string) => `a test accepts more than ${tag}`,

  // Help: what an option or argument is called
  valueLogin: "LOGIN",
  valueName: "NAME",

  // Log lines
  handlerTookLong: (what: string, seconds: number) => `the box's handler for ${what} took over ${seconds} s`,
  requestAnsweredBefore: (id: string) => `the agent spool's ${id} was answered before, so it wasn't applied again`,
  requestFailedLog: (kind: string, id: string, why: string) => `the agent spool's ${kind} request ${id} failed: ${why}`,
  outcomeNotWritten: (id: string, result: string, why: string) => `the outcome of the agent spool's ${id} (${result}) couldn't be written: ${why}`,
  nonceNotMadeLog: (subject: string, why: string) => `the nonce for ${subject} couldn't be made: ${why}`,
  handlerLeftRunning: (what: string, seconds: number) => `the box's handler for ${what} took over ${seconds} s, and was left running`,
  childReportDropped: (id: string, message: string) => `${id}: a report was dropped: ${message}`,
  childEventDropped: (id: string, type: string) => `${id}: an event of type ${type} isn't one this op writes, so it was dropped`,
  childEventNotWritten: (message: string) => `an event wasn't written: ${message}`,
  childJobNotBootedOut: (id: string, code: number) => `${id}: its job couldn't be booted out (launchctl exit ${code}); the guard tries again`,
  childReportsUnreadable: (id: string, why: string) => `${id}: its child's reports can't be read: ${why}`,
  logCut: (max: number) => `(taskbox cut this log at ${max} bytes)\n`,
  launchdListUnreadable: "launchd's list of jobs couldn't be read, so op jobs no record names weren't looked for",
  childJobStillRuns: (id: string, label: string) => `${id}: its job ${label} couldn't be booted out, so its child may still run`,
  hookStartLog: (slot: number, name: string, why: string) => `slot ${slot}: ${name} at the job's start: ${why}`,
  hookNoAnswer: (seconds: number) => `no answer in ${seconds} s`,
  hookRunnerEndLog: (slot: number, name: string, why: string) => `slot ${slot}: ${name} at the runner's end: ${why}`,
  hookAfterJobLog: (slot: number, name: string, why: string) => `slot ${slot}: ${name} after the job: ${why}`,
  passCouldntStart: (name: string, why: string) => `the ${name} pass couldn't start: ${why}`,
  passFailed: (name: string, why: string) => `the ${name} pass failed: ${why}`,
  passTimes: (times: number) => ` ${times} times`,
  passFailedTimes: (name: string, times: string, why: string) => `the ${name} pass failed${times}: ${why}`,
  spoolRemovedNotPlain: (name: string) => `removed the spool's ${name}, which isn't a plain file`,
  spoolStuckOne: " that isn't a plain file",
  spoolStuckMany: "s that aren't plain files",
  spoolStuckNames: (stuck: number, which: string) => `the spool holds ${stuck} name${which} and can't be removed, such as a folder`,
  spoolStuckFiles: (stuck: number, plural: string) => `the spool holds ${stuck} file${plural} that can't be removed, passed over`,
  spoolRemovedOld: (count: number, minutes: number) => `removed ${count} of the spool's files that aren't requests it reads, over ${minutes} minutes old`,
  spoolDroppedOldest: (count: number, max: number) => `dropped the ${count} oldest of the spool's files, past ${max}`,
  spoolLeftRest: "left the rest of the spool for the next pass",
  spoolNameNotRemoved: (name: string) => `the spool's ${name} couldn't be removed, so it wasn't applied`,
  spoolDropFlood: (count: number) => `${count} past the spool's cap`,
  spoolDropCap: (count: number) => `${count} past its kind's cap`,
  spoolDropScreened: (count: number) => `${count} that couldn't be taken`,
  spoolDropExpired: (count: number) => `${count} expired`,
  tailscaledLoadedAgain: "tailscaled is loaded again.",
  tailscaledLoaded: "it loaded",
  tailscaledLoadFailed: (code: number, seconds: number) => `launchctl exit ${code}, trying again in ${seconds} s`,
  tailscaledNotLoaded: (seconds: number, outcome: string) => `tailscaled's LaunchDaemon was on disk but not loaded for ${seconds} s, so the guard loaded it: ${outcome}.`,
  tailscaleLine: (line: string) => `tailscale: ${line}`,
  tailscaleRotationFailed: (why: string) => `the Tailscale rotation couldn't be settled: ${why}`,
  tailscaledSocket: (why: string) => `tailscaled's socket: ${why}`,
  workspacesLine: (line: string) => `workspaces: ${line}`,
  workspacesNothingWrong: "workspaces: nothing is wrong now",
  guardRunsAs: (was: string) => `runs as ${was}`,
  guardNotLaunchd: "wasn't started by launchd",
  guardTwoWriters: (cause: string, label: string) => `the guard writes workspaces only as ${cause}, and this one ${label}, so it keeps Screen Sharing's rules only: two guards would be two writers`,
  commandFailed: (cmd: string, stderr: string) => `${cmd} failed: ${stderr}`,
  softnetMoved: (service: string) => `moved Softnet to its own folder, which only root and ${service} can enter`,
  softnetClosed: (service: string) => `put back Softnet's setuid bit and closed its folder to all but root and ${service}: the update that laid out this install had dropped them`,
  softnetNotMoved: (why: string) => `Softnet wasn't moved to its own folder yet: ${why}`,
  guardwatchStill: (what: string, secs: number) => `${what} hasn't moved for ${secs} s; if it still hasn't on the next run, it is restarted`,
  guardwatchTwice: (what: string, secs: number) => `${what} hasn't moved for ${secs} s, on two runs in a row`,
  guardwatchNoBeat: (what: string, secs: number) => `${what} has run for ${secs} s without writing a beat`,
  guardwatchLeftAlone: (why: string, times: number) => `${why}, but guardwatch has restarted it ${times} times this hour, so it leaves it alone. At the box: as your admin user, type taskbox update`,
  guardwatchProblem: (why: string) => `guardwatch: ${why}.`,
  guardwatchKeeperNotLoaded: "the key broker isn't loaded in launchd though the box holds App keys; the guard puts it back",
  guardwatchRefused: (code: number) => `, but launchctl refused (exit ${code})`,
  guardwatchRestarted: (why: string, refused: string) => `guardwatch: ${why}, so it was restarted${refused}.`,
  redacted: "[redacted]",
  serviceAccountMissingLog: (name: string) => `accounts: the service account ${name} isn't on this Mac`,
  serviceAccountBack: (name: string) => `accounts: the service account ${name} is back`,
  loopKilled: " with SIGKILL",
  loopForcedToEnd: (minutes: number, kill: string) => `The loop was ending and hadn't ended ${minutes} min after the guard first saw it, so the guard ended it${kill}: the loop was forced to end.`,
  opsNoClock: "this boot's time can't be read, so ops wait",
  opEndedLog: (id: string, type: string, state: string, why: string) => `${id}: the ${type} ${state}${why}.`,
  agentSpoolLine: (line: string) => `agent spool: ${line}`,
  spoolRemovedUnread: (drops: string) => `removed unread, ${drops}`,
  connectCodesRefused: (count: number) => `${count} connect codes refused by the box`,
  agentSpoolThisPass: (parts: string) => `The agent spool this pass: ${parts}.`,
  agentSpoolClosed: (closed: string) => `the agent spool: ${closed}, so the spool is closed`,
} as const;
