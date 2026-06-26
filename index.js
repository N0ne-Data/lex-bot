// index.js — Discord Bot + Express Backend
// Runs as a single Node.js process on Railway

import { Client, GatewayIntentBits, Partials, ActionRowBuilder, ButtonBuilder, ButtonStyle, Events, SlashCommandBuilder, REST, Routes } from "discord.js";
import express from "express";
import { createClient } from "@supabase/supabase-js";
import crypto from "crypto";

// ─── CONFIG (set these as Railway environment variables) ───────────────────────
const DISCORD_TOKEN       = process.env.DISCORD_TOKEN;
const DISCORD_CLIENT_ID   = process.env.DISCORD_CLIENT_ID;
const DISCORD_GUILD_ID    = process.env.DISCORD_GUILD_ID;       // Your server ID
const MEMBER_ROLE_ID      = process.env.MEMBER_ROLE_ID;         // Role to assign on verify
const UNVERIFIED_ROLE_ID  = process.env.UNVERIFIED_ROLE_ID;     // Optional: role to remove
const SUPABASE_URL        = process.env.SUPABASE_URL;
const SUPABASE_KEY        = process.env.SUPABASE_SERVICE_KEY;   // Use service role key
const PORT                = process.env.PORT || 3000;
const ROBLOX_SECRET       = process.env.ROBLOX_SECRET;          // A random secret string you set yourself

// ─── CLIENTS ──────────────────────────────────────────────────────────────────
const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

const discordClient = new Client({
	intents: [
		GatewayIntentBits.Guilds,
		GatewayIntentBits.GuildMembers,
		GatewayIntentBits.DirectMessages,
	],
	partials: [Partials.Channel, Partials.Message],
});

const app = express();
app.use(express.json());

// ─── IN-MEMORY PENDING SESSIONS ───────────────────────────────────────────────
// { discordCode: { discordUserId, discordUsername, step, robloxUserId, robloxUsername, confirmCode, expiresAt } }
const pendingSessions = new Map();

const CODE_TTL_MS = 10 * 60 * 1000; // 10 minutes to complete verification

function generateCode(length = 6) {
	const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
	let code = "";
	for (let i = 0; i < length; i++) {
		code += chars[Math.floor(Math.random() * chars.length)];
	}
	return code;
}

function cleanExpiredSessions() {
	const now = Date.now();
	for (const [key, session] of pendingSessions.entries()) {
		if (session.expiresAt < now) pendingSessions.delete(key);
	}
}
setInterval(cleanExpiredSessions, 60_000);

// ─── DISCORD: REGISTER SLASH COMMANDS ─────────────────────────────────────────
async function registerCommands() {
	const commands = [
		new SlashCommandBuilder()
			.setName("verify")
			.setDescription("Start the Roblox verification process")
			.toJSON(),
	];

	const rest = new REST({ version: "10" }).setToken(DISCORD_TOKEN);
	await rest.put(Routes.applicationGuildCommands(DISCORD_CLIENT_ID, DISCORD_GUILD_ID), { body: commands });
	console.log("[Discord] Slash commands registered.");
}

// ─── DISCORD: EVENTS ──────────────────────────────────────────────────────────
discordClient.once(Events.ClientReady, async () => {
	console.log(`[Discord] Logged in as ${discordClient.user.tag}`);
	await registerCommands();
});

// Handle /verify command
discordClient.on(Events.InteractionCreate, async (interaction) => {
	if (!interaction.isChatInputCommand()) return;

	if (interaction.commandName === "verify") {
		// Only usable in the unverified channel (or any channel — we reply ephemerally)
		const member = interaction.member;

		// Check if already verified in DB
		const { data: existing } = await supabase
			.from("verified_users")
			.select("discord_id")
			.eq("discord_id", interaction.user.id)
			.maybeSingle();

		if (existing) {
			return interaction.reply({
				content: "✅ You are already verified!",
				ephemeral: true,
			});
		}

		// Generate a code for this Discord user
		const code = generateCode(6);
		pendingSessions.set(code, {
			discordUserId: interaction.user.id,
			discordUsername: interaction.user.tag,
			step: 1, // Waiting for Roblox game to submit this code
			expiresAt: Date.now() + CODE_TTL_MS,
		});

		// DM the user
		try {
			await interaction.user.send({
				content: [
					"👋 **Welcome to the Rinnox verification!**",
					"",
					"To verify, join our Roblox verification game and enter this code:",
					"",
					`\`\`\`${code}\`\`\``,
					"",
					"⏳ This code expires in **10 minutes**.",
				].join("\n"),
			});

			await interaction.reply({
				content: "📬 I've sent you a DM with your verification code! Check your Direct Messages.",
				ephemeral: true,
			});
		} catch (err) {
			await interaction.reply({
				content: "❌ I couldn't DM you! Please enable Direct Messages from server members in your Privacy Settings, then try again.",
				ephemeral: true,
			});
		}
	}
});

// Handle Yes/No button interactions
discordClient.on(Events.InteractionCreate, async (interaction) => {
	if (!interaction.isButton()) return;

	const [action, confirmCode] = interaction.customId.split(":");

	if (action === "verify_yes") {
		const session = pendingSessions.get(confirmCode);
		if (!session || session.step !== 2) {
			return interaction.update({ content: "❌ Session expired or invalid. Please run `/verify` again.", components: [] });
		}

		// Generate the final confirmation code to send back to Roblox
		const finalCode = generateCode(8);
		session.confirmCode = finalCode;
		session.step = 3; // Waiting for Roblox to submit confirm code

		await interaction.update({
			content: [
				`✅ Got it! Now go back to the Roblox game and enter this confirmation code:`,
				"",
				`\`\`\`${finalCode}\`\`\``,
				"",
				"⏳ This code also expires in **10 minutes**.",
			].join("\n"),
			components: [],
		});

	} else if (action === "verify_no") {
		const session = pendingSessions.get(confirmCode);
		if (session) {
			// Clean up and let them start over
			pendingSessions.delete(confirmCode);
		}
		await interaction.update({
			content: "❌ Verification cancelled. Please run `/verify` again in the server.",
			components: [],
		});
	}
});

// Helper: assign verified role to a Discord user
async function assignVerifiedRole(discordUserId) {
	try {
		const guild = await discordClient.guilds.fetch(DISCORD_GUILD_ID);
		const member = await guild.members.fetch(discordUserId);

		await member.roles.add(MEMBER_ROLE_ID);

		if (UNVERIFIED_ROLE_ID) {
			await member.roles.remove(UNVERIFIED_ROLE_ID).catch(() => {});
		}
	} catch (err) {
		console.error("[Discord] Failed to assign role:", err);
	}
}

// ─── EXPRESS: ROUTES (called by Roblox) ───────────────────────────────────────

// Middleware: verify requests come from your Roblox game
function verifyRobloxSecret(req, res, next) {
	const secret = req.headers["x-roblox-secret"];
	if (!secret || secret !== ROBLOX_SECRET) {
		return res.status(401).json({ success: false, message: "Unauthorized." });
	}
	next();
}

// POST /roblox/submit
// Called by Roblox when player submits their first code
app.post("/roblox/submit", verifyRobloxSecret, async (req, res) => {
	const { robloxUserId, robloxUsername, code } = req.body;

	if (!robloxUserId || !robloxUsername || !code) {
		return res.json({ success: false, message: "Missing fields." });
	}

	// Check if already verified
	const { data: existing } = await supabase
		.from("verified_users")
		.select("discord_id")
		.eq("roblox_user_id", robloxUserId)
		.maybeSingle();

	if (existing) {
		return res.json({ success: false, message: "This Roblox account is already verified." });
	}

	const session = pendingSessions.get(code.toUpperCase());

	if (!session) {
		return res.json({ success: false, message: "Invalid or expired code." });
	}
	if (session.step !== 1) {
		return res.json({ success: false, message: "Code already used or session is in wrong state." });
	}
	if (Date.now() > session.expiresAt) {
		pendingSessions.delete(code);
		return res.json({ success: false, message: "Code expired. Please run /verify again." });
	}

	// Attach Roblox info to session and advance to step 2
	session.robloxUserId = robloxUserId;
	session.robloxUsername = robloxUsername;
	session.step = 2;
	// Use the same code as the key for the yes/no buttons
	session.codeKey = code.toUpperCase();

	// DM the Discord user asking to confirm their Roblox account
	try {
		const discordUser = await discordClient.users.fetch(session.discordUserId);
		const row = new ActionRowBuilder().addComponents(
			new ButtonBuilder()
				.setCustomId(`verify_yes:${code.toUpperCase()}`)
				.setLabel("✅ Yes, that's me!")
				.setStyle(ButtonStyle.Success),
			new ButtonBuilder()
				.setCustomId(`verify_no:${code.toUpperCase()}`)
				.setLabel("❌ No, that's not me")
				.setStyle(ButtonStyle.Danger),
		);

		await discordUser.send({
			content: `🔎 Is this your Roblox account?\n\n**${robloxUsername}**\n\nClick Yes to continue, or No to cancel.`,
			components: [row],
		});
	} catch (err) {
		console.error("[Discord] Failed to DM user for confirmation:", err);
		return res.json({ success: false, message: "Could not reach your Discord DMs. Make sure DMs are open." });
	}

	return res.json({ success: true, message: "Check your Discord DMs to confirm your account." });
});

// POST /roblox/confirm
// Called by Roblox when player submits the confirmation code
app.post("/roblox/confirm", verifyRobloxSecret, async (req, res) => {
	const { robloxUserId, code } = req.body;

	if (!robloxUserId || !code) {
		return res.json({ success: false, message: "Missing fields." });
	}

	// Find the session by confirmCode
	let foundSession = null;
	let foundKey = null;

	for (const [key, session] of pendingSessions.entries()) {
		if (session.robloxUserId === robloxUserId && session.confirmCode === code.toUpperCase() && session.step === 3) {
			foundSession = session;
			foundKey = key;
			break;
		}
	}

	if (!foundSession) {
		return res.json({ success: false, message: "Invalid or expired confirmation code." });
	}
	if (Date.now() > foundSession.expiresAt) {
		pendingSessions.delete(foundKey);
		return res.json({ success: false, message: "Session expired. Please run /verify again." });
	}

	// Save to Supabase
	const { error } = await supabase.from("verified_users").insert({
		discord_id: foundSession.discordUserId,
		discord_username: foundSession.discordUsername,
		roblox_user_id: foundSession.robloxUserId,
		roblox_username: foundSession.robloxUsername,
		verified_at: new Date().toISOString(),
	});

	if (error) {
		console.error("[Supabase] Insert error:", error);
		return res.json({ success: false, message: "Database error. Please try again." });
	}

	// Assign Discord role
	await assignVerifiedRole(foundSession.discordUserId);

	// DM success message
	try {
		const discordUser = await discordClient.users.fetch(foundSession.discordUserId);
		await discordUser.send(`🎉 You're now verified as **${foundSession.robloxUsername}** on Roblox! Welcome to the server.`);
	} catch {}

	pendingSessions.delete(foundKey);

	return res.json({ success: true, message: "Verified successfully! Welcome." });
});

// GET /roblox/check?robloxUserId=xxx
// Called by Roblox on player join to check if already verified
app.get("/roblox/check", verifyRobloxSecret, async (req, res) => {
	const { robloxUserId } = req.query;
	if (!robloxUserId) return res.json({ verified: false });

	const { data } = await supabase
		.from("verified_users")
		.select("discord_id")
		.eq("roblox_user_id", robloxUserId)
		.maybeSingle();

	return res.json({ verified: !!data });
});

// Health check
app.get("/", (_, res) => res.send("Rinnox Verification Backend is running."));

// ─── START ─────────────────────────────────────────────────────────────────────
app.listen(PORT, () => console.log(`[Express] Listening on port ${PORT}`));
discordClient.login(DISCORD_TOKEN);
