# Security Policy

## Supported versions

Security fixes are applied to the latest published version.

## Reporting a vulnerability

Please report vulnerabilities privately to the repository maintainers through
GitHub's private vulnerability reporting feature. Do not include private keys,
seed phrases, credentials, or production payment data in a report.

Include the affected version, reproduction steps, expected impact, and any
suggested mitigation. Maintainers will acknowledge the report and coordinate a
fix and disclosure timeline.

## Charging credentials and location

Reservation and charging-session access tokens authorize private Gateway
operations. Do not log them, include them in telemetry events, or persist them
without encryption. The SDK refuses cross-origin workflow URLs by default so a
Gateway cannot redirect these credentials to another origin.

The SDK never derives location from an IP address. An optional `robotPosition`
is used only in local memory to choose among discovered stations and is not
included in Gateway requests.
