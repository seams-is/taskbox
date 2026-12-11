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

- **Keys.** One random key per bucket, made by the Mac that makes it and kept in its Keychain. Other Macs get it
  from that Mac over the signed channel, only if the bucket's level names them. A Mac that takes no secrets gets none.
- **Access.** Each use gets an hour's S3 key from the storage Mac, allowed in by the bucket's policy: the owner and
  `--writers` write; readers read.
- **History.** Every version is kept for the bucket's history days, then pruned; `--expire` deletes old files.
  Unfinished uploads go after 24 h.
- **Jobs.** `--bucket` mounts it read-only at `~/buckets/NAME` in the job's VM (NFS on macOS, FUSE on Linux). The job
  runs on the Mac that holds the bucket: the VM reads the bucket's ciphertext folder, shared read-only.
- **Closing.** Off winds down read-only for 7 days so each Mac can export its buckets, then closes; the data is kept
  30 days unless `--delete`. Closing at once, or deleting kept data, takes the person's yes.
