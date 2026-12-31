const express = require('express');
const cors = require('cors');
const app = express(); 

app.use(cors()); 
app.use(express.json());

// Wix API configuration
const WIX_API_KEY = process.env.WIX_API_KEY;
const WIX_ACCOUNT_ID = process.env.WIX_ACCOUNT_ID;
const WIX_SITE_ID = process.env.WIX_SITE_ID;

const { AsyncLocalStorage } = require('async_hooks');
const authorStore = new AsyncLocalStorage(); // holds { apiKey, models } for one request

// Models come from each author's saved slots. No house models here.
const MODEL_TEMPS = {}; // empty for now, until we update callAI

const TEMPTATION = [
  { name: 'Chaste',       temp: 0.65, note: 'Content: No spice needed. May still reflect characters internal dirty thoughts.' },
  { name: 'Temptation',   temp: 0.95, note: 'Intensity: a pull. Build tension, longing and restraint. Take note of the character profile and enhance their psychology. If the scene calls for spice, amp it up.' },
  { name: 'Obsession',    temp: 0.95, note: 'Intensity: obsessive and consuming. Let desire and fixation escalate. Take note of the character profile and enhance their psychology.' },
  { name: 'Surrender',    temp: 0.95, note: 'Intensity: resistance gives way. Lean fully into the heat. Enhance character psychology.' },
  { name: 'Unrestrained', temp: 0.68, note: 'Intensity: nothing held back. Follow the scene wherever it goes.' }
];

function buildChain(models, primary, backup) {
  const chain = [models[primary], models[backup]].filter(Boolean);
  if (!chain.length) throw new Error('No model saved for this slot. Add one in My Models.');
  let saved = {};
  try { saved = JSON.parse(models.modelSettings || '{}')[primary] || {}; } catch (e) {}
  const read = (v, min, max) =>
    v === '' || v == null || isNaN(v) ? undefined : Math.min(max, Math.max(min, Number(v)));
  chain.settings = { temp: read(saved.temp, 0, 2), tokens: read(saved.tokens, 100, 32000) };
  return chain;
}

function getTemptation(level, models) {
  const n = Number(level);
  const i = Number.isInteger(n) && n >= 0 && n <= 4 ? n : 0;
  return { ...TEMPTATION[i], chain: buildChain(models, `model${i + 1}`, `backup${i + 1}`) };
}

function getChatChain(personaType, models) {
  return personaType === 'author-mode'
    ? buildChain(models, 'authorMode1', 'authorBackup1')
    : buildChain(models, 'chat1', 'chatBackup1');
}

// ============================================
// AI CALL WITH FALLBACK
// ============================================
async function callAI(messages, temperature = 0.85, maxTokens = 6500, label = 'AI', modelChain) {
  const { apiKey, models = {} } = authorStore.getStore() || {};
  if (!apiKey) throw new Error("Add your OpenRouter API key in My Models");

  const chain = (Array.isArray(modelChain) && modelChain.length)
    ? modelChain
    : buildChain(models, 'model1', 'backup1')
  for (const model of chain) {
    try {
      console.log(`🤖 [${label}] Trying model: ${model}`);

      const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`,
          'HTTP-Referer': 'https://amygonzalez305.wixsite.com/the-draft-reaper/devil-muse-server',
          'X-Title': 'Devil Muse'
        },
        body: JSON.stringify({
          model,
          messages,
          temperature: chain.settings?.temp ?? temperature,
          max_tokens: chain.settings?.tokens ?? maxTokens
        })

      });

      if (!response.ok) {
        console.error(`❌ ${model} failed with status ${response.status}`);
        continue;
      }

      const data = await response.json();
      const text = data?.choices?.[0]?.message?.content;

      if (!text || !text.trim()) {
        console.error(`⚠️ ${model} returned empty content (finish_reason: ${data?.choices?.[0]?.finish_reason})`);
        continue;
      }

      console.log(`✅ Success with ${model}`);
      return text;

    } catch (error) {
      console.error(`❌ ${model} error:`, error.message);
    }
  }

  throw new Error("Both models failed. Check your model names, API key and OpenRouter credits.");
}


// ============================================
// QUERY WIX CMS
// ============================================
async function queryWixCMS(collection, filter = {}, limit = 10) {
  try {
    console.log(`🔍 Querying Wix collection: ${collection}`);
    
    const response = await fetch(`https://www.wixapis.com/wix-data/v2/items/query`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': WIX_API_KEY,
        'wix-site-id': WIX_SITE_ID,
        'wix-account-id': WIX_ACCOUNT_ID
      },
      body: JSON.stringify({
        dataCollectionId: collection,
        query: {
          filter: filter,
          sort: [],
          paging: { limit: limit }
        }
      })
    });
    
    if (!response.ok) {
      const errorText = await response.text();
      console.error(`❌ Wix API error for ${collection}:`, errorText);
      return { items: [] };
    }
    
    const data = await response.json();
    console.log(`✅ Found ${data.dataItems?.length || 0} items in ${collection}`);
    return { items: data.dataItems || [] };
    
  } catch (error) {
    console.error(`❌ Error querying ${collection}:`, error);
    return { items: [] };
  }
}

// ============================================
// MEMBERS TOKENS
// ============================================

const crypto = require('crypto'); // using import? import crypto from 'crypto';

function memberFromToken(token) {
  const secret = process.env.AUTHOR_TOKEN_SECRET;
  const [payload, sig] = String(token || '').split('.');
  if (!secret || !payload || !sig) return null;
  const expected = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  if (sig.length !== expected.length ||
      !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  const { m, exp } = JSON.parse(Buffer.from(payload, 'base64url').toString());
  return exp > Date.now() ? m : null;
}

async function loadAuthor(req, res, next) {
  try {
    const memberId = memberFromToken(req.body?.authorToken);
    delete req.body.authorToken;
    if (!memberId) {
      return res.status(401).json({ status: 'error', error: 'Please refresh the page and log in again.' });
    }

    const mine = { _owner: { $eq: memberId } };
    const [members, keys] = await Promise.all([
      queryWixCMS('Members', mine, 1),
      queryWixCMS('AuthorKeys', mine, 1)
    ]);
    const models = members.items[0]?.data || {};
    const apiKey = String(keys.items[0]?.data?.api || '').trim();
    if (!apiKey) {
      return res.status(400).json({ status: 'error', error: 'Add your OpenRouter API key in My Models.' });
    }

    req.body.authorModels = models; // replaces anything the browser sent
    authorStore.run({ apiKey, models }, next);
  } catch (err) {
    console.error('loadAuthor failed:', err.message);
    res.status(500).json({ status: 'error', error: 'Could not load your settings.' });
  }
}


// ============================================
// GET CHARACTER CONTEXT FROM WIX (MULTI-CHARACTER)
// ============================================
async function getCharacterContext(characterTags) {
  if (!characterTags || characterTags.length === 0) {
    return "";
  }

  // Normalize to an array, trim, and drop empties/duplicates
  const tags = [...new Set(
    (Array.isArray(characterTags) ? characterTags : [characterTags])
      .map(t => String(t).trim())
      .filter(Boolean)
  )];

  if (tags.length === 0) return "";

  const asText = (v) => {
    if (!v) return "";
    if (typeof v === "string") return v;
    if (typeof v === "object" && Object.keys(v).length === 0) return "";
    return JSON.stringify(v, null, 2);
  };

  // Fetch one character's context block
  async function fetchOne(charTag) {
    console.log("👤 Fetching character:", charTag);

    const result = await queryWixCMS("Characters", {
      charactertags: { $eq: charTag }
    }, 1);

    if (!result.items || result.items.length === 0) {
      console.log("⚠️ No character found for tag:", charTag);
      return "";
    }

    const d = result.items[0].data || {};
    const personality = d.bloodlineOriginsghostOrigin || d.chatbot || "";
    const arcs = asText(d.testamentJson);
    const fingerprints = asText(d.fingerprintsJson);

    let block = `=== CHARACTER: ${charTag} ===\n${personality}`;
    if (arcs) block += `\n\nCHARACTER ARCS (testament):\n${arcs}`;
    if (fingerprints) block += `\n\nCHARACTER FINGERPRINTS (signature traits and habits):\n${fingerprints}`;

    console.log(`✅ ${charTag} | personality:`, personality ? "YES" : "NO",
      "| arcs:", arcs ? "YES" : "NO",
      "| fingerprints:", fingerprints ? "YES" : "NO");

    return block;
  }

  // Run all lookups in parallel
  const blocks = (await Promise.all(tags.map(fetchOne))).filter(Boolean);

  return blocks.join("\n\n");
}

// ============================================
// GET CHAT HISTORY FROM WIX
// ============================================
async function getChatHistory(characterTags) {
  if (!characterTags) {
    console.log("❌ No characterTags provided");
    return [];
  }
  
  const charTag = Array.isArray(characterTags) ? characterTags[0] : characterTags;
  console.log("💬 Fetching chat history for character tag:", charTag);
  
  // Query ChatWithCharacters by charactertags field (NOT the reference field)
  const result = await queryWixCMS("ChatWithCharacters", {
    charactertags: { $eq: charTag }
  }, 5);
  
  console.log(`📊 Found ${result.items.length} chat sessions for character tag: ${charTag}`);
  
  if (result.items.length > 0) {
    const chatHistory = result.items.map(item => {
      try {
        const chatBox = item.data?.chatBox;
        const messages = typeof chatBox === 'string' ? JSON.parse(chatBox) : chatBox;
        return { messages: messages || [] };
      } catch (e) {
        return { messages: [] };
      }
    });
    
    return chatHistory;
  }
  
  console.log("⚠️ No chat history found for this character");
  return [];
}
// ============================================
// GET RELATED CHAPTERS FROM WIX
// ============================================
// How many of the most recent summaries Devil gets (the bible covers the rest).
const RECENT_SUMMARY_COUNT = 2;

async function getRelatedChapters(storyTags) {
  if (!storyTags || storyTags.length === 0) {
    return [];
  }

  const storyTag = Array.isArray(storyTags) ? storyTags[0] : storyTags;
  console.log("📚 Fetching chapters with tag:", storyTag);

  const result = await queryWixCMS("Chapters", {
    storyTag: { $eq: storyTag }
  }, 100);

  if (result.items.length === 0) return [];

  // Story bible lives on one of the Chapters records
  const bibleItem = result.items.find(it => (it.data?.storyBible || "").trim());
  const bible = bibleItem ? bibleItem.data.storyBible.trim() : "";

  // Oldest to newest, so numbering stays right before we trim to the recent ones
  const sorted = result.items
    .filter(it => (it.data?.summary || "").trim())
    .sort((a, b) => new Date(a.data?._createdDate?.$date || a.data?._createdDate) - new Date(b.data?._createdDate?.$date || b.data?._createdDate));
  const chapters = sorted
    .map((item, i) => ({
      title: `Chapter ${i + 1}`,
      content: item.data.summary.substring(0, 800)
    }))
    .slice(-RECENT_SUMMARY_COUNT);

  if (bible) {
    chapters.unshift({ title: "Story Bible", content: bible.substring(0, 6000) });
  }

  console.log(`✅ Sending ${chapters.length} items (bible: ${bible ? "yes" : "no"})`);
  return chapters;
}

// ============================================
// GET CATALYST INTEL FROM WIX (MULTI-CATALYST)
// ============================================
async function getCatalystIntel(catalystTags) {
  if (!catalystTags || catalystTags.length === 0) {
    return "";
  }

  const tags = [...new Set(
    (Array.isArray(catalystTags) ? catalystTags : [catalystTags])
      .map(t => String(t).trim())
      .filter(Boolean)
  )];

  if (tags.length === 0) return "";

  async function fetchOne(catalystTag) {
    console.log("⚡ Fetching catalyst intel:", catalystTag);

    const result = await queryWixCMS("Catalyst", {
  title: { $eq: catalystTag }
}, 1);

    if (!result.items || result.items.length === 0) {
      console.log("⚠️ No catalyst intel found for tag:", catalystTag);
      return "";
    }
    // 👇 guard goes here
  const found = result.items[0].data;
  if (found.title !== catalystTag) {
    console.log(`🚨 Catalyst mismatch: asked for ${catalystTag}, got ${found.title}`);
    return "";
  }

    const catalystInfo = JSON.stringify(result.items[0].data, null, 2);
    console.log("✅ Catalyst intel:", catalystTag);
    return `=== CATALYST: ${catalystTag} ===\n${catalystInfo}`;
  }
  

  const blocks = (await Promise.all(tags.map(fetchOne))).filter(Boolean);
  return blocks.join("\n\n");
}

// ============================================
// CLEAN WIX ITEM DATA (strips system fields + empties)
// ============================================
function cleanItemData(data = {}) {
  const skip = ['_id', '_owner', '_createdDate', '_updatedDate'];
  const cleaned = {};
  for (const [key, value] of Object.entries(data)) {
    if (skip.includes(key)) continue;
    if (value === undefined || value === null || value === "") continue;
    if (Array.isArray(value) && value.length === 0) continue;
    cleaned[key] = value;
  }
  return cleaned;
}

// ============================================
// GET WRAITH RECORD FROM WIX
// ============================================
async function getWraithRecordTags(wraithTags) {
  if (!wraithTags || wraithTags.length === 0) {
    return "";
  }

  const tags = (Array.isArray(wraithTags) ? wraithTags : [wraithTags]).filter(Boolean);
  console.log("👻 Fetching wraith record:", tags);

  const fields = ["locationTag", "ritualTag", "symboltag"];
  const conditions = [];
  tags.forEach(tag => {
    fields.forEach(field => {
      conditions.push({ [field]: { $contains: tag } });
    });
  });

  const result = await queryWixCMS("WraithRecords", { $or: conditions }, 3);

  if (result.items.length > 0) {
    const wraithInfo = result.items
      .map(item => JSON.stringify(cleanItemData(item.data), null, 2))
      .join("\n\n");
    console.log(`✅ Wraith record: ${result.items.length} found`);
    return wraithInfo;
  }

  console.log("⚠️ No wraith record found for these tags");
  return "";
}

// ============================================
// GET LOREBOOK FROM WIX
// ============================================
async function getLorebookTags(loreTags) {
  if (!loreTags || loreTags.length === 0) {
    return "";
  }

  const tags = (Array.isArray(loreTags) ? loreTags : [loreTags]).filter(Boolean);
  console.log("📖 Fetching lorebook entries:", tags);

  const fields = ["orgTag", "bloodlinesTag", "lawTag", "magicTag", "secretsTag", "mythTag"];
  const conditions = [];
  tags.forEach(tag => {
    fields.forEach(field => {
      conditions.push({ [field]: { $contains: tag } });
    });
  });

  const result = await queryWixCMS("Lorebook", { $or: conditions }, 5);

  if (result.items.length > 0) {
    const loreInfo = result.items
      .map(item => JSON.stringify(cleanItemData(item.data), null, 2))
      .join("\n\n");
    console.log(`✅ Lorebook: ${result.items.length} entries found`);
    return loreInfo;
  }

  console.log("⚠️ No lorebook entries found for these tags");
  return "";
}

// ============================================
// UPDATED DEVIL POV - WITH CATALYST CONTEXT
// ============================================

app.post('/devil-pov',  loadAuthor, async (req, res) => {
  try {
    console.log("👿 Devil POV - Full context mode");
    const startTime = Date.now();

    const {
      characterName,
      characterTags,
      storyTags,
      toneTags,
      catalystTags,
      temptation,
      authorModels
    } = req.body;

    // Accept either casing from the frontend
    const wraithTags = req.body.wraithTags || req.body.WraithTags || [];
    const loreTags = req.body.loreTags || req.body.LoreTags || [];

    // ============================================
    // FETCH ALL CONTEXT FROM WIX IN PARALLEL
    // ============================================
    console.log("🔍 Fetching context from Wix CMS...");
    const contextStart = Date.now();

    const [characterContext, chatHistory, relatedChapters, catalystIntel, wraithRecord, loreIntel] = await Promise.all([
      getCharacterContext(characterTags),
      getChatHistory(characterTags),
      getRelatedChapters(storyTags),
      getCatalystIntel(catalystTags),
      getWraithRecordTags(wraithTags),
      getLorebookTags(loreTags)
    ]);

    console.log(`✅ Context fetched in ${Date.now() - contextStart}ms`);

    // ============================================
    // BUILD SYSTEM PROMPT
    // ============================================
    const toList = (tags) => Array.isArray(tags) ? tags.join(', ') : tags;

    const characterTraits = characterTags?.length > 0 ? `Character traits: ${toList(characterTags)}` : '';
    const storyContext = storyTags?.length > 0 ? `Story: ${toList(storyTags)}` : '';
    const toneContext = toneTags?.length > 0 ? `Tone: ${toList(toneTags)}` : '';
    const wraithContext = wraithTags?.length > 0 ? `Wraith Record: ${toList(wraithTags)}` : '';
    const loreContext = loreTags?.length > 0 ? `Lorebook: ${toList(loreTags)}` : '';

    let systemPrompt = `You are ${characterName || 'the antagonist'}, a dark and complex character.

${characterTraits}
${storyContext}
${toneContext}
${wraithContext}
${loreContext}`;

    // Add character personality
    if (characterContext) {
      systemPrompt += `\n\nYOUR CORE PERSONALITY:\n${characterContext}`;
    }

    // Add wraith record
    if (wraithRecord) {
      systemPrompt += `\n\nWRAITH RECORD (locations, rituals, symbols - treat as canon):\n${wraithRecord}`;
    }

    // Add lorebook
    if (loreIntel) {
      systemPrompt += `\n\nLOREBOOK (world canon - do not contradict):\n${loreIntel}`;
    }

    // Split the story bible out of the related chapters
    const storyBibleItem = relatedChapters.find(ch => ch.title === "Story Bible");
    const storyBible = storyBibleItem ? storyBibleItem.content : "";
    const recentChapters = relatedChapters.filter(ch => ch.title !== "Story Bible");

    // Add story bible
    if (storyBible) {
      systemPrompt += `\n\nSTORY BIBLE (established canon for this story - do not contradict, keep consistent):\n${storyBible}`;
    }

    // Add recent chapters
    if (recentChapters.length > 0) {
      systemPrompt += `\n\nRECENT CHAPTERS FROM THIS STORY:\n`;
      recentChapters.forEach(ch => {
        systemPrompt += `[${ch.title}]\n${ch.content}\n\n`;
      });
    }

    // Add chat history
    if (chatHistory.length > 0) {
      systemPrompt += `\n\nCONVERSATIONS THE AUTHOR HAS HAD WITH YOU:\n`;
      chatHistory.forEach((session, idx) => {
        systemPrompt += `\n[Session ${idx + 1}]\n`;
        session.messages?.slice(-5).forEach(msg => {
          systemPrompt += `${msg.type === 'user' ? 'AUTHOR' : 'YOU'}: ${msg.text}\n`;
        });
      });
    }


    const t = getTemptation(temptation, authorModels);
systemPrompt += `\n\n${t.note}`;
    

 

// ============================================
// CATALYST ENFORCEMENT - THIS IS NON-NEGOTIABLE
// ============================================
let userPrompt = `Write the next chapter from your twisted perspective, picking up from where the story left off - minimum of 1400 words and maximum of 1600 and dropping at a cliff hanger.

Be DARK, VISCERAL, and UNAPOLOGETICALLY YOURSELF. Show your motivations, your twisted logic, your desires. Make the reader uncomfortable. Make them understand you even as they fear you.

Write ONLY the chapter from your POV. Feel free to escalate, create new scenes within narrative, and challenge the story. No explanations, no meta-commentary. Pure character voice. Write in grounded, full literary sentences with natural, sharp dialogue. Avoid melodramatic clichés, theatrical dialogue tags, and overused tropes like smirked, breath hitched, pulse thundered, palpable, or "Not X, it's Y" contrasts.
`;

if (catalystIntel) {
  userPrompt = `MANDATORY STORY BEATS - YOU MUST FOLLOW THESE EXACTLY:
${catalystIntel}

Now write the next chapter from your twisted perspective. You MUST hit the beats specified above. Do not deviate from the catalyst structure. But feel free to expand. 

Be DARK, VISCERAL, and UNAPOLOGETICALLY YOURSELF in HOW you execute these beats, but the WHAT (the beats themselves) is non-negotiable.

Write ONLY the chapter from your POV. No explanations, no meta-commentary. Pure character voice executing the required narrative beats. Write in grounded, full literary sentences with natural, sharp dialogue. Avoid melodramatic clichés, theatrical dialogue tags, and overused tropes like smirked, breath hitched, pulse thundered, palpable, or "Not X, it's Y" contrasts.
`;

  console.log("⚡ CATALYST ENFORCED - Beats are mandatory");
}

    console.log("📊 Context summary:");
    console.log("   Total prompt length:", systemPrompt.length, "chars");
    console.log("   Character personality:", characterContext ? "YES" : "NO");
    console.log("   Chat history:", chatHistory.length, "sessions");
    console.log("   Recent chapters:", recentChapters.length);
    console.log("   Story bible:", storyBible ? `YES (${storyBible.length} chars) ✅` : "NO ❌");
    console.log("   Catalyst intel:", catalystIntel ? "ENFORCED ⚡" : "NO");
    console.log("   Wraith record:", wraithRecord ? "YES" : "NO");
    console.log("   Lorebook:", loreIntel ? "YES" : "NO");
   
    
    // ============================================
    // CALL AI
    // ============================================
    console.log("🤖 Calling AI...");
    const aiStart = Date.now();

        const result = await callAI([
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt }
    ], t.temp, 6500, 'DevilPOV', t.chain);

    console.log(`✅ AI responded in ${Date.now() - aiStart}ms`);
    console.log(`🎉 Total time: ${Date.now() - startTime}ms`);
    

    res.json({
      status: 'success',
      result: result,
      charsGenerated: result.length,
      processingTime: Date.now() - startTime,
      contextUsed: {
        characterPersonality: !!characterContext,
        chatSessions: chatHistory.length,
        relatedChapters: recentChapters.length,
        storyBible: !!storyBible,
        catalystIntel: !!catalystIntel,
        catalystEnforced: !!catalystIntel,
        wraithRecord: !!wraithRecord,
        loreIntel: !!loreIntel
      }
    });

  } catch (err) {
    console.error("❌ Devil POV error:", err);
    res.status(500).json({
      error: 'Devil POV failed',
      details: err.message
    });
  }
});

// ============================================
// START SERVER
// ============================================
const PORT = process.env.PORT || 3333;
app.listen(PORT, () => {
  console.log(`🔥 Devil Muse listening on port ${PORT}`);
  console.log(`   Models and API keys: supplied by each author`);
});
