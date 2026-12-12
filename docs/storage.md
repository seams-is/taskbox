# Storage

A Mac that offers storage (`taskbox offer …,storage`, or Storage in Taskbox's menu) keeps encrypted, versioned
buckets for itself and its paired Macs. It runs [versitygw](https://github.com/versity/versitygw) over a folder of
its own; [rclone](https://rclone.org) encrypts every file on the Mac that writes it, so the store holds only
ciphertext and no key. Both tools are pinned by version and SHA-256 in `versions.json`.

```
taskbox bucket mb art --on studio            # paired: every paired Mac reads it
taskbox bucket mb notes --readers mac-a,mac-b --history 14
taskbox bucket cp ./renders s3://art/renders/
taskbox bucket ls s3://art/renders/
taskbox bucket restore s3://art/renders/a.exr --at 2h
taskbox bucket export art ~/Desktop/art
taskbox run --kind linux --on studio --bucket art -- ls ~/buckets/art
taskbox storage close [--days 7] [--delete] [--now]
```

- **Keys.** One random key and id per bucket, made by the Mac that makes it and kept in its Keychain. Other Macs get
  the key from that Mac over the signed channel, only if that Mac's own record of the bucket (written at `mb` and
  `set`) names them; never on the host's word. A Mac that takes no secrets gets none. A name made again is a new
  bucket with a new key; keys for removed buckets are dropped. Revoking a reader stops its access to the store, not
  the key it holds: only re-encrypting under a new key does that.
- **Access.** Each use gets an hour's S3 key from the storage Mac, allowed in by the bucket's policy: the owner and
  `--writers` write, deleting only by delete markers; readers read. Only the store's pruner removes history.
- **History.** Every version is kept for the bucket's history days, then pruned; `--expire` deletes old files.
  Unfinished uploads go after 24 h.
- **Jobs.** `--bucket` mounts it read-only at `~/buckets/NAME` in the job's VM (NFS on macOS, FUSE on Linux). The job
  runs on the Mac that holds the bucket, which mounts only buckets the sending Mac may read, while they are live.
- **The person's yes.** `bucket rb`, keeping less history or expiring sooner (`bucket set`), and closing now or with
  `--delete` each take one Touch ID (or the password) in Taskbox on the owner's Mac, checked where the change is made.
- **Closing.** Off winds down read-only for 7 days so each Mac can export its buckets, then closes; the data is kept
  30 days unless `--delete`. The store stops with taskbox, and a leftover one is ended at start.
- **What leaks.** To the storage Mac: sizes (to 16 B), times, object counts and folder shape. Crypt doesn't bind a
  file's content to its name, so a writer can swap whole files between names unnoticed. The store's port is open to
  every tailnet device, not only paired Macs: every request still needs a key.
