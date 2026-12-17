# Kitsuvo

Less AI. Less slop. Fast browsing. Fewer AI-built sites. Local slop evidence.

This plugin connects your AI client to Kitsuvo. Kitsuvo helps you inspect AI-built websites, read the observations behind a verdict, and check pages at phone, tablet, and desktop sizes.

![Kitsuvo logo](assets/icon-256.png)

## What you can do

- Set up the installed Kitsuvo desktop browser.
- Open websites, read page text, and interact with accessible elements.
- Inspect AI-builder, slop, and impersonation clues without treating how a site was made as proof of harm.
- Compare responsive layouts.
- Browse directly in Codex’s live renderer with the `kitsuvo-codex` skill and
  request local Kitsuvo evidence for the selected page. This mode does not
  require a screenshot host. Automatic filtering and native-profile features
  are not installed into Codex by this skill.

## Requirements and supported clients

Install Kitsuvo from https://kitsuvo.com on Windows or macOS and place `kitsuvo` on PATH. The plugin starts `kitsuvo mcp`; it does not download or bundle the native executable. The executable is the publicly distributed Kitsuvo desktop application, maintained in a separate private repository. Reviewers should install the desktop app first and test the local MCP connection.

The local server runs in Claude Code and Cowork. It does not run on Claude web or mobile. Read `browser_status` and request screenshots only when the connected build reports support for the requested capture mode. If status is unavailable or capture is unsupported, use snapshots and state that visual checks were not performed. Do not infer screenshot support from the operating system alone.

Download and extract the integrations archive from https://kitsuvo.com/integrations.
Run `claude plugin marketplace add ./` from the extracted folder, then install in
Claude Code 2.1.275 or later with:

```text
/plugin install kitsuvo --marketplace kitsuvo-browser
```

## Data handling

The packaged plugin runs `kitsuvo mcp`, which uses the normal persistent browser profile by default, including its signed-in sessions. Configure `args` as `["mcp", "--separate-profile"]` for review without personal browsing data on Windows or macOS 14 or later. Sensitive sign-in pages and password fields remain protected in either mode. No sensitive-profile opt-ins are included in this package.

The server receives tool arguments, including URLs and any text the user asks it to type. It returns page text, snapshots, reports, and supported screenshots to the connected AI client. Pages can contain personal data. The native browser may retain local cookies, history, settings, and downloads until the user clears data in the configured profile. Normal-profile mode shares that data with ordinary browsing; a separate profile retains its own data. There is no Kitsuvo-hosted data service in this package and no fixed automatic deletion period.

Navigation contacts the websites the user opens. User-requested interactions can send entered text to those websites. Those destinations are chosen by the user, not a fixed vendor list. The plugin's skills do not add analytics or their own cloud upload service. If the user separately enables a cloud verdict provider in the native app, a short page summary is handled according to that provider's settings and terms. The connected AI client's data policy governs tool results it receives.

Privacy: https://kitsuvo.com/privacy
Terms: https://kitsuvo.com/terms
Support: mailto:hello@kitsuvo.com

## Reviewer walkthrough

1. Install Kitsuvo, then install this plugin and run the setup skill.
2. Ask to open https://example.com, read the page snapshot, and explain the detection report.
3. Resize the page to phone and desktop sizes and compare the layout.
4. Confirm an identity-provider page is refused and password fields are not typed into.
5. Remove the native executable from PATH and confirm setup explains the missing dependency.

No hosted account or API key is required. Local MCP automation uses the normal persistent browser profile by default, including its signed-in sessions. For review without personal data, configure the server arguments as `["mcp", "--separate-profile"]` and do not enter real credentials or confidential data.

## License

Proprietary personal-use integration license. See [LICENSE](LICENSE). The separately distributed native app and third-party dependencies retain their own licenses.
