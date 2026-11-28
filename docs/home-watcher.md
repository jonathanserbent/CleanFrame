# Home watcher (no root)

`app/service/watcher.js` is a Tizen web service bundled with CleanFrame (`<package>.HomeWatcher`).
It makes the remote's Home button return to CleanFrame without root or native settings,
for firmware where the SDB package-name route is closed. The design follows
[AeroTizen's watcher](https://github.com/helalaou/AeroTizen/blob/main/docs/home-pc-flow.md).

## How it works

Every 500 ms the service asks the TV's local API (`127.0.0.1:8001/api/v2/applications/<id>`)
whether CleanFrame is visible. When CleanFrame has been hidden for 1.5 s it reopens it, unless:

| Condition | Why |
| --- | --- |
| An app opened from CleanFrame is visible, or running but never reports visibility | Don't cover the app being watched |
| Another installed app reports itself visible | Follow it instead |
| CleanFrame opened Samsung Home, Settings or an input | The viewer asked for that screen |
| CleanFrame was covered again within 8 s of a reopen | Home pressed twice, or an app button pressed twice |
| Art Mode is on, or the TV isn't powered on | Never interrupt Art Mode or standby |

CleanFrame tells the service what it opened with a service app control (`command=watch|pause`).

### Art Mode check (Frame)

The service queries the art channel (`ws://127.0.0.1:8001/api/v2/channels/com.samsung.art-app`,
`get_artmode_status`, addressed `to: broadcast`). On the tested LS03F the channel reliably replies
`on` in Art Mode, but outside Art Mode it may reply `off` or stay silent, and
`org.tizen.art-app` can stay resident afterwards. So `on` blocks, `off` allows, and silence allows
only if the art app isn't running or a second query is also silent.

## Behaviour on the tested TV

QN43LS03FAFXZA (2025 Frame), firmware T-PTMFAKUC-0090-1301.0, Tizen 9.0, checked 2026-11-27 using
remote keys sent over the local remote-control channel:

| Action | Result |
| --- | --- |
| Home from CleanFrame | Samsung Home, then CleanFrame about 3 s later |
| Home twice | Stays on Samsung Home until CleanFrame is opened again |
| Art Mode (Power) | Left alone; the watcher waits while Art Mode reports `on` |
| App opened from a CleanFrame tile | Not covered |
| Home inside YouTube, Spotify, Stremio, Dropout, TV Plus | Stays on Samsung Home: these apps never report visibility |
| Home inside Moonlight | Returns to CleanFrame (reports visibility) |
| Back out of an app until it closes | Returns to CleanFrame about 10 s after the app was opened |

Not yet checked: startup after a full power cycle (`on-boot` may be ignored for apps signed with a
non-partner certificate), and long-running stability.

## Debugging

```powershell
sdb -s <TV_IP>:26101 forward tcp:47791 tcp:47791
Invoke-RestMethod http://127.0.0.1:47791/status
```

`/status` shows the launcher ID, the last Art Mode check, pause state, watched app and a short log.
`/contexts` lists running app contexts. Both are read-only and listen only on the TV's loopback.
