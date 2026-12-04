# Option A: a Mac you own as the host

One Mac runs T3 Code as a background service, and all code and agent runs live on it. Your phone and other computers connect to it through T3 Connect, so you can start, watch, and steer its threads from anywhere. It costs nothing beyond the Mac.

Roles, as set up and tested on the author's devices:

| Device | Role |
|---|---|
| Host Mac (a MacBook here) | Runs T3 as a background service. Code, credentials, and long-running work live here. |
| Phone | Drives the host through T3 Connect. Runs nothing itself. |
| Second Mac | Drives the host the same way, and can also run its own local T3 for projects that stay on that machine. |

Commands checked against `t3` v0.1.13 (`t3 <command> --help`) and macOS 27 (`man pmset`, `man caffeinate`). Tested end to end on 2026-12-03 and 2026-12-04.

The limit of this option: the host has to be awake, logged in, and online. If it sleeps, restarts, or loses its network, the other devices lose it too. When that matters, see [Option B, the cloud workstation](cloud-setup.md).

## Step 1. Run T3 as a background service

Needs T3 0.1.13 or newer, for both the desktop app and the `t3` CLI. Check with `t3 --version`. The app installs `t3` in `~/.t3/bin`, which isn't on the default PATH. Add it in your shell profile:

```bash
[ -d "$HOME/.t3/bin" ] && export PATH="$HOME/.t3/bin:$PATH"
```

Only one T3 server can use `~/.t3` at a time, and the desktop app doesn't hand off to the service on its own. If the service holds `~/.t3`, the app shows "This T3 home is unavailable" and quits. So the app has to stop running its own server first, then connect to the service like any other machine.

On the host:

1. In the T3 app, choose **Turn off local environment**. The app relaunches without its own server.
2. In a terminal:

   ```bash
   t3 service install
   t3 up --connect
   ```

   `t3 service install` runs T3 as a background service for your user (a launchd agent on macOS), so it keeps going when the app is closed. `t3 up --connect` turns on T3 Connect with your T3 account.
3. Pair the app with the service. Run `t3 pair --label host-app`, then in the app choose **Add pairing link** and paste the link. The link expires in 5 minutes. Your threads come back, since the service uses the same `~/.t3`.

Check it:

```bash
t3 status            # Service installed · t3@0.1.13 (or newer); T3 Connect on
t3 service status
lsof -nP -iTCP:3773 -sTCP:LISTEN   # should be the t3 process, not "T3 Code"
```

The service log is `~/.t3/userdata/logs/boot-service.log`. A line saying another server owns this T3 home means the app is still running its own server; go back to item 1.

If T3 restarts during `t3 up`, any agent turn in progress stops. Run it when nothing is mid-task.

To update T3 later: update the app, then run `t3 update`, which moves the CLI and the service to the new version.

## Step 2. Keep the Mac awake

Agents only run while the Mac is awake. When it sleeps, T3 goes offline and any running session pauses.

Note your current settings first, so you can undo: `pmset -g custom`.

**Plugged in:** never sleep on the charger. The display can still turn off.

```bash
sudo pmset -c sleep 0
```

`-c` applies to the charger only; `sleep 0` turns off the system sleep timer.

**On battery, lid open:** before you step away, run this in a terminal tab and leave it:

```bash
caffeinate -i
```

It prevents idle sleep until you press Ctrl-C. If you'd rather never think about it, `sudo pmset -b sleep 0` does the same permanently on battery, at the cost of battery life.

**Lid closed:** a MacBook only stays awake with the lid closed when an external display, keyboard or mouse, and power are all connected (Apple: "Use your Mac notebook computer with the display closed"). Without a display, closing the lid sleeps it even on the charger, and `sleep 0` doesn't change that. Leave the lid open and lock the screen instead.

Check the settings in use:

```bash
pmset -g
```

## Step 3. Decide on automatic restarts

With FileVault on, a restarted Mac waits at the unlock screen and nothing runs until you log in. An automatic macOS update that reboots overnight takes T3 offline until you're back at the desk, and stops any agent run in progress.

If you leave long runs going, turn off installing macOS updates in System Settings > General > Software Update > Automatic Updates, keep security responses on, and install the rest when you're at the desk. If you drive the host only now and then, leaving updates on costs you the odd evening offline.

## Step 4. Check from the phone

1. Lock the host (Ctrl-Cmd-Q) with the lid open and power connected. A locked Mac keeps running.
2. Open T3 on the phone and sign in with the same T3 account. The host shows as an online environment.
3. Wait at least 10 minutes so the host goes idle, then start a small thread on a project there and watch it run.

If the host doesn't show up after sign-in, run `t3 pair --label phone` on the host and scan the QR code it prints.

Tested 2026-12-04 on the charger: with the lid open and the Mac locked for 10+ minutes, the phone reached it with no delay. With the lid closed and no external display, the Mac slept within minutes, and the phone's message waited until the lid was opened.

## Step 5. A second computer

1. Install T3 0.1.13 or newer and sign in with the same T3 account. Leave its local environment on; it has its own `~/.t3`, so it doesn't conflict with the host.
2. The app shows both environments: the host through T3 Connect, and this computer's local one. No pairing needed (tested 2026-12-04).
3. Pick the environment per project. Threads on the host keep running when you close this computer; threads on the local environment stop when it sleeps.

If the host doesn't show up, run `t3 pair --label second-mac` on the host and use **Add pairing link** on this computer.

Not yet tested: `t3 environment link`, which lets agents in one environment work in another.

## Undo

```bash
t3 service uninstall
sudo pmset -c sleep <minutes>   # the value `pmset -g custom` showed before
```

Then choose **Turn on local environment** in the T3 app, so it runs its own server again.
