# Work Mac as the workhorse

Set up the work MacBook so T3 Code keeps running when you step away, and drive it from your phone or personal Mac through T3 Connect. This replaces the parked EC2 workstation and costs nothing.

Roles:

| Device | Role |
|---|---|
| Work Mac | Runs T3 as a background service. Long-running work lives here. |
| Phone | Connects to the work Mac through T3 Connect. |
| Personal Mac | Connects to the work Mac the same way, and runs its own local T3 for personal projects while it's open. |

Commands checked against `t3` v0.1.13 (`t3 <command> --help`) and macOS 27 (`man pmset`, `man caffeinate`).

## Step 1. Run T3 as a background service

On the work Mac:

```bash
t3 service install
t3 up --connect
```

`t3 service install` runs T3 as a background service for your user, so it keeps going when the T3 app window is closed. `t3 up --connect` turns on T3 Connect with your T3 account. Without the service, T3 runs only while the app is open.

Check it:

```bash
t3 status            # Service should be installed; T3 Connect on
t3 service status
```

If T3 restarts during `t3 up`, any agent turn in progress stops. Run it when nothing is mid-task.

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

**Lid closed:** only works with an external display, keyboard or mouse, and power connected (Apple: "Use your Mac notebook computer with the display closed"). Without a display, closing the lid sleeps the Mac no matter what.

Check the settings in use:

```bash
pmset -g
```

## Step 3. Stop surprise restarts

With FileVault on, a restarted Mac waits at the unlock screen and nothing runs until you log in. A restart while you're away takes T3 offline until you're back.

In System Settings > General > Software Update > Automatic Updates, turn off installing macOS updates automatically. Keep security responses on if you like; install the rest when you're at the desk.

## Step 4. Check from the phone

1. Step away from the work Mac (lock it with Ctrl-Cmd-Q; a locked Mac keeps running).
2. Open T3 on the phone. The work Mac should show as online.
3. Start a small thread on a work project and watch it run.

## Step 5. Personal Mac

1. Open T3 on the personal Mac. Signed in to the same T3 account, it can reach the work Mac like the phone does.
2. Personal projects started locally on the personal Mac run there, and stop when it sleeps. Anything that should keep running after you close the lid belongs on the work Mac.

Not yet tested: whether one T3 app shows the local environment and the work Mac side by side, and `t3 environment link` (which lets agents in one environment work in another). Try both once Step 4 works, and update this doc with what you find.

## Undo

```bash
t3 service uninstall
sudo pmset -c sleep <minutes>   # the value `pmset -g custom` showed before
```
