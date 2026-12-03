import Pusher from "pusher-js";
import debounce from "p-debounce";

const KEFKA_ROLL_TEMPLATE = "systems/dimensionalwar/templates/roll.hbs";

/**
 * Classify a single raw die result using the DW crit/fail threshold bands.
 * Returns display data for both the Foundry template and IRC color tokens.
 */
function classifyRollResult(raw, die, critMult = 1, failMult = 1) {
  const divineFailMax = Math.ceil(die * 0.01 * failMult);
  const botchMax = Math.floor(die * 0.05 * failMult);
  const divineMin = Math.floor(die * (1 - 0.01 * critMult) + 1);
  const critMin = Math.floor(die * (1 - 0.05 * critMult) + 1);
  if (raw <= divineFailMax)
    return {
      cssClass: "divine-fail roll-bold",
      rCol: 4,
      pCol: 4,
      tCol: 4,
      // NOTE: bold is encoded as "1"/"0" (never an empty string) because the
      // IRC-side mIRC $gettok() parser collapses empty tokens between
      // consecutive delimiters, which would shift every field after this
      // one (e.g. the active/strike field). See Kefka_scripts mirroring code.
      bold: "1"
    };
  if (raw >= divineMin)
    return { cssClass: "divine", rCol: 10, pCol: 10, tCol: 10, bold: "0" };
  if (raw <= botchMax)
    return { cssClass: "fail", rCol: 5, pCol: 4, tCol: 7, bold: "0" };
  if (raw >= critMin)
    return { cssClass: "crit", rCol: 12, pCol: 12, tCol: 7, bold: "0" };
  return { cssClass: "", rCol: 14, pCol: 14, tCol: 7, bold: "0" };
}

function inferActiveDice(rolls, ...formulas) {
  const active = rolls.map(() => true);
  const formula = formulas.find(value => typeof value === "string" && value);
  const keepMatch = formula?.match(/\d*[ds]\d+(kh|kl)(\d*)/i);
  if (!keepMatch) return active;

  const keepType = keepMatch[1].toLowerCase();
  const groupSize = Number(keepMatch[2]) || 2;
  for (let groupStart = 0; groupStart < rolls.length; groupStart += groupSize) {
    const groupEnd = Math.min(groupStart + groupSize, rolls.length);
    let keptIndex = groupStart;
    for (let index = groupStart + 1; index < groupEnd; index++) {
      const candidate = rolls[index][0];
      const kept = rolls[keptIndex][0];
      if (
        (keepType === "kl" && candidate < kept) ||
        (keepType === "kh" && candidate >= kept)
      ) {
        keptIndex = index;
      }
    }
    for (let index = groupStart; index < groupEnd; index++) {
      active[index] = index === keptIndex;
    }
  }
  return active;
}

/**
 * Build unified dice display data from an evaluated DiceTerm.
 * Returns template-ready dice array, pre-formatted IRC token string,
 * the overall h4 CSS class, and the tooltip grand total.
 */
function buildDiceData(
  dieTerm,
  die,
  operator,
  bonus,
  isSkillZero,
  critMult = 1,
  failMult = 1
) {
  const dice = [];
  const tokenParts = [];

  for (const r of dieTerm.results) {
    const raw = r.result;
    const total = isSkillZero
      ? raw
      : operator === "-"
        ? raw - bonus
        : raw + bonus;
    const cls = classifyRollResult(raw, die, critMult, failMult);
    const strikethrough = !r.active;

    const cssClass = [cls.cssClass, strikethrough ? "discarded" : ""]
      .filter(Boolean)
      .join(" ");

    dice.push({ result: raw, total, cssClass });
    // Active field is encoded as "1"/"0" (matching Kefka's own %active
    // convention: 1 = kept, 0 = dropped/strikethrough) rather than
    // "$true"/"$false", both to stay consistent with the mIRC-side format
    // and because mIRC's $gettok() truthiness checks treat any non-empty
    // string (including the literal text "$false") as true.
    tokenParts.push(
      `${total}:${raw}:${cls.rCol}:${cls.pCol}:${cls.tCol}:${cls.bold}:${r.active ? "1" : "0"}`
    );
  }

  const specialDie = dice.find(
    d => d.cssClass && !d.cssClass.includes("discarded")
  );
  const overallClass = specialDie?.cssClass
    ? `roll ${specialDie.cssClass}`
    : "";

  return { dice, ircTokens: tokenParts.join(" "), overallClass };
}

/**
 * Return each die term in the roll paired with its associated operator+bonus.
 * The bonus is the first OperatorTerm+NumericTerm pair that follows the die
 * before the next die term begins.
 * DwSkillDiceTerm extends Die, so both skill and standard dice are captured.
 */
function getDieGroups(terms) {
  const groups = [];
  for (let i = 0; i < terms.length; i++) {
    const term = terms[i];
    if (!(term instanceof foundry.dice.terms.Die)) continue;
    let operator = "",
      bonus = 0;
    for (let j = i + 1; j < terms.length; j++) {
      const t = terms[j];
      if (t instanceof foundry.dice.terms.Die) break;
      if (
        t instanceof foundry.dice.terms.OperatorTerm &&
        j + 1 < terms.length &&
        terms[j + 1] instanceof foundry.dice.terms.NumericTerm
      ) {
        operator = t.operator;
        bonus = terms[j + 1].number;
        break;
      }
    }
    groups.push({ term, operator, bonus });
  }
  return groups;
}

const initPusher = async () => {
  const endpoint =
    game.settings.get("kefka-sync", "pusherAuthorizationEndpoint") || "";

  if (
    typeof game.kefkasync?.pusher !== "undefined" &&
    game.kefkasync.pusher.state === "connected"
  ) {
    game.kefkasync.pusher.disconnect();
  }

  game.kefkasync = {};

  const pusher = new Pusher(
    game.settings.get("kefka-sync", "pusherAppKey") || "",
    {
      cluster: game.settings.get("kefka-sync", "pusherCluster") || "mt1",
      channelAuthorization: {
        endpoint,
        params: {
          user_name: game.settings.get("kefka-sync", "pusherUser") || "",
          token: game.settings.get("kefka-sync", "pusherToken") || ""
        }
      }
    }
  );

  const rollDiceChannel = pusher.subscribe("private-foundry-roll-dice");

  await new Promise(resolve => {
    rollDiceChannel.bind("pusher:subscription_succeeded", () => {
      resolve();
    });
  });

  game.kefkasync = {
    pusher,
    rollDiceChannel
  };
};
const initPusherDebounce = debounce(async () => {
  await initPusher();
}, 600);

Hooks.once("init", () => {
  game.settings.register("kefka-sync", "pusherAppKey", {
    scope: "world",
    config: true,
    name: "Pusher App Key",
    hint: "The app key for PusherJs",
    type: String,
    default: "",
    onChange() {
      initPusherDebounce();
    }
  });
  game.settings.register("kefka-sync", "pusherCluster", {
    scope: "world",
    config: true,
    name: "Pusher Cluster",
    hint: "The cluster for PusherJs",
    type: String,
    choices: {
      mt1: "N. Virginia (mt1)",
      us2: "Ohio (us2)",
      us3: "Oregon (us3)",
      eu: "Ireland (eu)",
      ap1: "Singapore (ap1)",
      ap2: "Mumbai (ap2)",
      ap3: "Tokyo (ap3)",
      ap4: "Sydney (ap4)",
      sa1: "Sao Paulo (sa1)"
    },
    default: "mt1",
    onChange() {
      initPusherDebounce();
    }
  });
  game.settings.register("kefka-sync", "pusherAuthorizationEndpoint", {
    scope: "world",
    config: true,
    name: "Pusher Authorization Endpoint",
    hint: "The authorization endpoint for PusherJs",
    type: String,
    onChange() {
      initPusherDebounce();
    }
  });
  game.settings.register("kefka-sync", "pusherUser", {
    scope: "world",
    config: true,
    name: "Pusher Authorization User",
    hint: "The authorization user name as defined in the phpBB WSAUTH config for PusherJs",
    type: String,
    onChange() {
      initPusherDebounce();
    }
  });
  game.settings.register("kefka-sync", "pusherToken", {
    scope: "world",
    config: true,
    name: "Pusher Authorization Token",
    hint: "The authorization token for the user as defined in the phpBB WSAUTH config for PusherJs",
    type: String,
    onChange() {
      initPusherDebounce();
    }
  });
  game.settings.register("kefka-sync", "ircChannel", {
    scope: "world",
    config: true,
    name: "Irc Channel",
    hint: "The active irc channel for the game",
    type: String
  });
  game.settings.register("kefka-sync", "ircGmNickname", {
    scope: "world",
    config: true,
    name: "Irc GM Nickname",
    hint: "The active irc nickname for the GM of the game",
    type: String
  });
});

Hooks.once("ready", async () => {
  if (game.user.id === game.users.activeGM.id) {
    await initPusher();
    game.kefkasync.rollDiceChannel.bind(
      "client-roll-dice-result",
      async data => {
        let { reason, rollMode, die, baseRoll, roll, rolls, user, nick } = data;
        if (baseRoll === roll) {
          baseRoll = undefined;
        }
        // Classify each die result and build template + IRC token data
        const inferredActive = inferActiveDice(rolls, roll, baseRoll);
        const dice = rolls.map(([result, total, active], index) => {
          const isActive =
            active === undefined
              ? inferredActive[index]
              : active === true || active === 1 || active === "1";
          return {
            result,
            total,
            cssClass: [
              classifyRollResult(result, die).cssClass,
              isActive ? "" : "discarded"
            ]
              .filter(Boolean)
              .join(" ")
          };
        });
        const specialDie = dice.find(
          d => d.cssClass && !d.cssClass.includes("discarded")
        );
        const overallClass = specialDie?.cssClass
          ? `roll ${specialDie.cssClass}`
          : "";
        const tooltipTotal = dice.reduce((s, d) => s + d.total, 0);

        // Reconstruct a minimal Roll so message.isRoll = true (enables collapsibility).
        // The actual display comes from custom content below.
        // Use Roll.create + evaluate (the safe API) inside a try-catch so any failure
        // degrades gracefully — the message still appears, just without collapse support.
        let rollMeta = null;
        try {
          rollMeta = await Roll.create(roll);
          await rollMeta.evaluate();
        } catch (e) {
          console.warn(
            "kefka-sync | Could not build roll metadata for collapsibility:",
            e
          );
          rollMeta = null;
        }

        const content =
          await foundry.applications.handlebars.renderTemplate(KEFKA_ROLL_TEMPLATE, {
          rollGroups: [
            {
              formulaLines: baseRoll ? [baseRoll, roll] : [roll],
              dice,
              overallClass,
              tooltipTotal,
              reason: reason || null
            }
          ]
        });

        const messageData = {
          content,
          rolls: rollMeta ? [rollMeta] : undefined,
          author: user,
          speaker: { alias: nick },
          flags: { "kefka-sync": { fromIrc: true } },
          whisper:
            rollMode === foundry.CONST.DICE_ROLL_MODES.PRIVATE
              ? [game.users.activeGM.id, !!user ? user : undefined]
              : undefined
        };
        ChatMessage.applyRollMode(messageData, rollMode);
        await ChatMessage.create(messageData);
      }
    );

    // IRC -> Foundry: turn an Effect Library effect on/off for a character.
    //   event:   client-foundry-effect
    //   payload: { nick, target, character, effect, action, silent }
    //     character  the character's call name (actor "Bot call name")
    //     effect     the library effect's NAME (the bot's flag name)
    //     action     "on" | "off" | "toggle" (default "toggle")
    //     silent     true = no reply (used by !flag / !removeflag, where most
    //                flags aren't library effects and should be ignored quietly)
    // Foundry -> IRC reply on client-foundry-effect-result (unless silent):
    //   { nick, target, ok, message }   (message is ready to print in IRC)
    game.kefkasync.rollDiceChannel.bind(
      "client-foundry-effect",
      async ({ nick, target, character, effect, action, silent } = {}) => {
        let result;
        try {
          const apply = game.dimensionalwar?.applyEffectByCallname;
          result = apply
            ? await apply({ character, effect, action })
            : {
                ok: false,
                message: "The Dimensional War system does not support effects."
              };
        } catch (error) {
          console.error("kefka-sync | Failed to apply effect from IRC:", error);
          result = { ok: false, message: "Failed to apply the effect." };
        }
        if (silent) return;
        game.kefkasync.rollDiceChannel.trigger("client-foundry-effect-result", {
          nick,
          target,
          ok: result.ok,
          message: result.message
        });
      }
    );

    // IRC -> Foundry: a character was KO'd (`!ko`). Removes that character's
    // effects that have "Remove effect on KO" checked.
    //   event:   client-foundry-ko
    //   payload: { nick, target, character, silent }   (character = call name)
    // Reply (unless silent) on client-foundry-effect-result: { nick, target, ok, message }
    game.kefkasync.rollDiceChannel.bind(
      "client-foundry-ko",
      async ({ nick, target, character, silent } = {}) => {
        let result;
        try {
          const ko = game.dimensionalwar?.koByCallname;
          result = ko
            ? await ko({ character })
            : {
                ok: false,
                message: "The Dimensional War system does not support effects."
              };
        } catch (error) {
          console.error("kefka-sync | Failed to process KO from IRC:", error);
          result = { ok: false, message: "Failed to remove KO effects." };
        }
        if (silent) return;
        game.kefkasync.rollDiceChannel.trigger("client-foundry-effect-result", {
          nick,
          target,
          ok: result.ok,
          message: result.message
        });
      }
    );

    // Foundry -> IRC: a character was KO'd in Foundry (HP dropped to 0 or
    // below). The system raises `dimensionalwar.actorKO` on every client; only
    // this (active GM) client forwards it, so IRC hears about each KO once.
    //   event:   client-foundry-actor-ko
    //   payload: { channel, character, name }
    //     channel    the IRC channel from this module's "ircChannel" setting
    //     character  the actor's call name
    // The IRC bot runs its normal `!ko` handling in that channel for the
    // character with that call name.
    Hooks.on("dimensionalwar.actorKO", actor => {
      if (game.user.id !== game.users.activeGM?.id) return;
      if (!game.kefkasync?.rollDiceChannel?.subscribed) return;
      const channel = game.settings.get("kefka-sync", "ircChannel") || "";
      if (!channel) return; // no IRC channel configured
      const character = actor.system?.callname;
      if (!character) return; // no call name = the bot can't identify them
      game.kefkasync.rollDiceChannel.trigger("client-foundry-actor-ko", {
        channel,
        character,
        name: actor.name
      });
    });

    // Foundry -> IRC: an Effect Library effect was turned on/off for a character.
    // The IRC bot adds/removes the matching flag (the flag name is the effect
    // name) without printing anything to the channel.
    //   event:   client-foundry-actor-flag
    //   payload: { channel, character, flag, action, rounds }
    //     action  "on" | "off"
    //     rounds  round count when the effect has a round/turn duration, else
    //             null (the flag is added with no duration)
    const sendFlag = (effect, action) => {
      if (game.user.id !== game.users.activeGM?.id) return;
      if (!game.kefkasync?.rollDiceChannel?.subscribed) return;
      const actor = effect?.parent;
      if (actor?.documentName !== "Actor") return;
      // Only Effect Library effects map to bot flags.
      if (!effect.getFlag("dimensionalwar", "libraryId")) return;
      const flag = String(effect.name ?? "").trim();
      if (!/^[\w-]+$/.test(flag)) return; // flags can't contain spaces
      const channel = game.settings.get("kefka-sync", "ircChannel") || "";
      const character = actor.system?.callname;
      if (!channel || !character) return;
      const duration = effect._source?.duration ?? {};
      const value = Number(duration.value);
      const timed =
        ["rounds", "turns"].includes(duration.units) &&
        Number.isFinite(value) &&
        value > 0;
      game.kefkasync.rollDiceChannel.trigger("client-foundry-actor-flag", {
        channel,
        character,
        flag,
        action,
        rounds: action === "on" && timed ? Math.round(value) : null
      });
    };
    Hooks.on("createActiveEffect", effect => {
      if (!effect.disabled) sendFlag(effect, "on");
    });
    Hooks.on("deleteActiveEffect", effect => {
      if (!effect.disabled) sendFlag(effect, "off");
    });
    Hooks.on("updateActiveEffect", (effect, changes) => {
      if ("disabled" in changes) sendFlag(effect, effect.disabled ? "off" : "on");
    });
  }
});

Hooks.once("diceSoNiceReady", () => {
  game.dice3d.messageHookDisabled = true;
});

// Apply the roll template to Foundry-originated roll messages so they
// share the same card format as IRC results (per-die coloration, s-notation, etc.).
Hooks.on("renderChatMessageHTML", (message, html) => {
  if (!game.user.isGM) return;
  // IRC results already have custom content; skip them
  if (message.getFlag?.("kefka-sync", "fromIrc")) return;
  if (!message.isRoll || !message.rolls?.length) return;

  const allRollGroups = [];

  for (const roll of message.rolls) {
    if (!roll?.terms) continue;

    const dieGroups = getDieGroups(roll.terms);
    if (!dieGroups.length) continue;

    const critMult = roll.options?.critMult ?? 1;
    const failMult = roll.options?.failMult ?? 1;
    const rollFlavor = roll.options?.flavor || roll.flavor || "";

    const rollGroups = dieGroups
      .filter(({ term }) => term.results?.length > 0)
      .map(({ term, operator, bonus }) => {
        const die = term.faces;
        const isSkillZero =
          term.constructor?.DENOMINATION === "s" && term.skillLevel === 0;
        const { dice, overallClass, tooltipTotal } = buildDiceData(
          term,
          die,
          operator,
          bonus,
          isSkillZero,
          critMult,
          failMult
        );
        const dieFlavor = term.options?.flavor || term.options?.flavour || "";

        const num = term.number ?? 1;
        const modStr = (term.modifiers || []).join("");
        const bonusStr = bonus > 0 ? `${operator}${bonus}` : "";
        const sFml =
          (term.constructor?.DENOMINATION === "s" &&
          term.skillLevel !== undefined
            ? `${num}s${term.skillLevel}${modStr}`
            : `${num}d${term.faces}${modStr}`) + bonusStr;
        const dFml = `${num}d${term.faces}${modStr}${bonusStr}`;
        const formulaLines = sFml !== dFml ? [sFml, dFml] : [sFml];

        return {
          formulaLines,
          dice,
          overallClass,
          tooltipTotal,
          reason: dieFlavor || null
        };
      });

    // Per-roll flavor fallback: use roll.options.flavor (set by DwRoll.propagateFlavor)
    if (rollGroups.length && !rollGroups.some(g => g.reason) && rollFlavor) {
      rollGroups[0].reason = rollFlavor;
    }

    allRollGroups.push(...rollGroups);
  }

  if (!allRollGroups.length) return;

  // Final message-level fallback for single-roll messages with no inline flavor
  if (!allRollGroups.some(g => g.reason) && message.flavor) {
    allRollGroups[0].reason = message.flavor;
  }

  const templateFn = Handlebars.partials[KEFKA_ROLL_TEMPLATE];
  if (!templateFn) return;

  const rendered = templateFn({ rollGroups: allRollGroups });
  const diceRollEls = html.querySelectorAll(".dice-roll");
  if (!diceRollEls.length) return;

  // Replace the first native block with the combined custom card, then
  // remove any remaining native blocks (one per roll in a multi-roll message).
  diceRollEls[0].outerHTML = rendered;
  html.querySelectorAll(".dice-roll").forEach((el, i) => {
    if (i > 0) el.remove();
  });
});

Hooks.on("createChatMessage", async (...args) => {
  if (!game.user.isGM) return;
  const [chatMessage] = args;
  if (!chatMessage.isRoll) return;
  // Skip messages that originated from IRC to prevent echo loops
  if (chatMessage.getFlag("kefka-sync", "fromIrc")) return;
  // Only the client with an active Pusher connection echoes to IRC.
  // Pusher is only initialized for the GM (in the ready hook), so this
  // naturally prevents duplicate triggers from other connected clients.
  if (
    game.kefkasync?.pusher?.connection?.state !== "connected" ||
    !game.kefkasync?.rollDiceChannel?.subscribed
  )
    return;

  const ircChannel = game.settings.get("kefka-sync", "ircChannel") || "";
  const ircGmNickname = game.settings.get("kefka-sync", "ircGmNickname") || "";
  if (!ircChannel || !ircGmNickname) return;

  if (!chatMessage.rolls?.length) return;

  // Collect groups across all rolls in the message (a macro can produce a
  // ChatMessage with multiple rolls — e.g. `/r 1s2+30` and `/r 1d3+2` sent
  // together will land in chatMessage.rolls[0] and chatMessage.rolls[1]).
  const groupData = [];
  for (const roll of chatMessage.rolls) {
    if (!roll?.terms) continue;
    const rollGroups = getDieGroups(roll.terms);
    if (!rollGroups.length) continue;

    const critMult = roll.options?.critMult ?? 1;
    const failMult = roll.options?.failMult ?? 1;
    const rollFlavor = roll.options?.flavor || roll.flavor || "";

    const processed = rollGroups
      .filter(({ term }) => term.results?.length > 0)
      .map(({ term, operator, bonus }) => {
        const die = term.faces;
        const diceNum = term.number ?? 1;
        const isSkillZero =
          term.constructor?.DENOMINATION === "s" && term.skillLevel === 0;
        const { ircTokens } = buildDiceData(
          term,
          die,
          operator,
          bonus,
          isSkillZero,
          critMult,
          failMult
        );
        const dieFlavor = term.options?.flavor || term.options?.flavour || "";
        const bonusStr = bonus > 0 ? String(bonus) : "";
        const modifiers = (term.modifiers || []).join("");
        return {
          die,
          diceNum,
          operator,
          bonus: bonusStr,
          modifiers,
          ircTokens,
          reason: dieFlavor
        };
      });

    // Per-roll flavor fallback: when no die carries inline flavor, use the
    // roll-level flavor (from `# text` in the chat command) for the first group.
    if (processed.length && !processed.some(g => g.reason) && rollFlavor) {
      processed[0].reason = rollFlavor;
    }

    groupData.push(...processed);
  }

  if (!groupData.length) return;

  // Fall back to message-level flavor for the first group when no die carries inline flavor
  if (!groupData.some(g => g.reason) && chatMessage.flavor) {
    groupData[0].reason = chatMessage.flavor;
  }

  let rollMode = foundry.CONST.DICE_ROLL_MODES.PUBLIC;

  if (chatMessage.blind === true) {
    // If the message is blind, treat it as a blind roll (only the GM sees it).
    // This is a workaround for the fact that Foundry doesn't set rollMode to
    // "blind" for blind rolls, even though the GM sees them as blind.
    rollMode = foundry.CONST.DICE_ROLL_MODES.BLIND;
  } else if (chatMessage.whisper?.length) {
    // If the message is whispered to the GM, treat it as a private roll.
    // This is a workaround for the fact that Foundry doesn't set rollMode to
    // "private" for whispered rolls, even though the GM sees them as private.
    if (
      chatMessage.whisper.includes(game.users.activeGM.id) &&
      chatMessage.whisper.length > 1
    ) {
      rollMode = foundry.CONST.DICE_ROLL_MODES.PRIVATE;
    } else if (
      chatMessage.whisper.includes(game.users.current.id) &&
      chatMessage.whisper.length === 1
    ) {
      rollMode = foundry.CONST.DICE_ROLL_MODES.SELF;
    }
  } else if (chatMessage.whisper?.length === 0 && chatMessage.blind === false) {
    rollMode = foundry.CONST.DICE_ROLL_MODES.PUBLIC;
  }

  const gmRoll = [
    foundry.CONST.DICE_ROLL_MODES.PRIVATE,
    foundry.CONST.DICE_ROLL_MODES.BLIND,
    foundry.CONST.DICE_ROLL_MODES.SELF
  ].includes(rollMode);

  game.kefkasync.rollDiceChannel.trigger("client-foundry-roll-echo", {
    nick: chatMessage.speaker?.alias || game.user.name,
    user: chatMessage.author?.id,
    rollMode,
    gmRoll,
    target: !gmRoll ? ircChannel : ircGmNickname,
    rolls: groupData.map(g => g.ircTokens),
    // chatMessage.flavor is HTML-sanitized by Foundry, which escapes "->" to "-&gt;"; restore it verbatim for IRC.
    reasons: groupData.map(g => g.reason?.replace(/-&gt;/g, "->") ?? g.reason),
    formulas: groupData.map(
      g => `${g.diceNum}d${g.die}${g.modifiers}${g.operator}${g.bonus}`
    )
  });
});
