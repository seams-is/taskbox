# Spike 3: what to run later on taskbox-1 (needs the owner, a person at the box, and a reboot)

Before (no restart yet, read-only; run on taskbox-1 over ssh):
    sw_vers -productVersion        # expect 26.x or later
    fdesetup status                # expect: FileVault is On.
    fdesetup list                  # which accounts can unlock; the test uses one of these
    fdesetup supportsauthrestart   # expect true (needed for the planned-restart path)
    systemsetup -getremotelogin    # expect On; turn on in Settings, Sharing, Remote Login if not
    networksetup -listallhardwareports; ifconfig en0 | grep inet   # Ethernet (or Wi-Fi?) and its LAN address
    # note the box's LAN IP and make it a DHCP reservation: Bonjour and Tailscale are on the locked volume.

Test 1, cold unlock over SSH (the real question):
    1. Owner at taskbox-1 stops the queue (no jobs), then: sudo shutdown -r now
    2. Do NOT type the password at the box's screen.
    3. From a second Mac on the same LAN: spikes/spike3/unlock-test.sh <fv-user> <box-ip>
    Pass: port 22 open at the lock screen; password accepted; a short disconnect; key login works; Tailscale
    returns; `fdesetup status` shows On. Record seconds from reboot to key login.
    Try Ethernet first. Repeat with only Wi-Fi if the box ever runs on Wi-Fi (Apple doesn't say it works).

Test 2, which account: repeat with each account from `fdesetup list`; and with a non-FileVault user (expect: refused).

Test 3, authrestart (planned restart, no unlock needed):
    printf '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>Username</key><string>FV_USER</string><key>Password</key><string>…</string></dict></plist>' | sudo fdesetup authrestart -inputplist
    (typed in by the owner at run time; never written to disk on the box). Pass: the box comes back to the
    login window with the data volume unlocked: ssh with keys and Tailscale work, no password anywhere.
    Then check it is one-shot: restart again with plain `sudo shutdown -r now`; expect the locked state.

Test 4, update path: `sudo softwareupdate --install --restart --user FV_USER --stdinpass <label>` is the
    Apple-silicon way to restart for an update; check whether it returns unlocked (unverified).

Stop conditions: if the box doesn't come back in 10 minutes, the owner types the password at the screen.
Nothing is left changed except Remote Login on (turn it back off if it was off) and the DHCP reservation.
