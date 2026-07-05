# Genitals backfill — human review (RESOLVED)

Dylan reviewed the ambiguous cards. Decisions applied below. Vocabulary: only
`penis`, `vagina`, `breasts`, `anus` — oral is the `oral` tag, never a genitals value.

## Decisions applied

### Gendered "his/her" oral cards — anatomy assigned from the his/her framing
| Card | performerGenitals | targetGenitals |
|------|-------------------|----------------|
| hh012 | — | `["vagina"]` |
| hh013 | — | `["vagina"]` |
| hh041 | — | `["penis"]` |
| hh042 | `["vagina"]` | — (she receives oral) |
| hh043 | `["vagina"]` | `["penis"]` (mutual) |
| hh045 | — | `["penis"]` |
| hh051 | — | — (kept null: spoken commands, no organ strictly required) |

(hh* values mirrored between `data/dares.json` and `public/packages/his-her.json`.)

### Specific-anatomy cards
| Card | targetGenitals | Reason |
|------|----------------|--------|
| d062 | `["vagina","anus"]` | internal "come-hither" stim = G-spot or prostate |
| d079 | `["penis"]` | deep-throat oral |
| ext_015 | `["anus"]` | anal sex — partner is the receiving party |
| ext_028 | `["penis"]` | foot job |

## Deliberately left null (decided: no specific body part required)

Generic gender-neutral oral / edging / toy cards — oral works on whatever the target
has, so a genitals requirement would wrongly exclude valid pairings without protecting
anyone. Hard-limit tags (`oral`, `explicit`, `anal`, …) already let players opt out.

`d048, d049, d050, d069, d070, d072, d077, d078, hh064, hh066, hh070, hh051, ext_012, ext_013`

All other cards were unambiguous during the original backfill and are not listed here.
