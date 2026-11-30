Gwen's persona (her system prompt) is not in this repository.

Edit it here:

    ~/Developer/lab-fleet/17-buzz/gwen/SOUL.md
    https://github.com/darthzen/lab-fleet/blob/main/17-buzz/gwen/SOUL.md

Commit and push that file to main. Fleet delivers it to the running pod as a
ConfigMap, and from 0.9.5 Gwen reads it again at the start of her next turn
after the mount is refreshed (about a minute): no restart and no image build.
See "Hot reload of skills and the persona" in README.md.

The service reads the persona from the file named by GWEN_PERSONA_FILE and
refuses to start without it. To run Gwen locally with the deployed persona:

    GWEN_PERSONA_FILE=~/Developer/lab-fleet/17-buzz/gwen/SOUL.md \
      OPENROUTER_API_KEY=... GWEN_ADAPTERS=cli npm run dev
