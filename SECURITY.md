# Security policy

## Reporting a vulnerability

Please report a vulnerability privately. Do not open an issue for it.

1. Open the [Security tab](https://github.com/Prev-I/gwc-edge/security) of this repository.
2. Choose **Report a vulnerability**. This is GitHub's private vulnerability reporting.
3. Describe what you found and how you found it.

The report stays private between you and the maintainer.

This covers the code in this repository and the production instance deployed from it. Other
instances are run by their own operators: a problem in one instance's own setup is for its
operator, but a flaw in the code itself is welcome here, whichever instance you found it on.

## Supported versions

Fixes go into `main` and the next release only; older releases are not patched. The production
instance deploys `main` once CI passes on it, so a fix reaches it shortly after it is merged. If
you run your own instance, update it to the latest release, or sync your fork with `main`.
