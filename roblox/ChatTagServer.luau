--!strict
-- Product: Chat-tag

local CollectionService = game:GetService("CollectionService")
local HttpService = game:GetService("HttpService")
local RunService = game:GetService("RunService")
local Players = game:GetService("Players")
local GroupService = game:GetService("GroupService")
local ReplicatedStorage = game:GetService("ReplicatedStorage")
local StarterPlayer = game:GetService("StarterPlayer")
local ServerScriptService = game:GetService("ServerScriptService")

local STORE_ID = "st_green_assets_hub"
local PRODUCT_NAME = "Chat-tag"
local PRODUCT_TAG = "LicensedAsset_" .. PRODUCT_NAME
local GREEN_ASSETS_ID = 126820649879372
local BOT_HEALTH_URL = "https://green-assets-licence.onrender.com/health"

type LicenseResult = {
	allowed: boolean,
	botDown: boolean,
	reason: string,
}

local function tagProductRoot(root: Instance)
	if root:IsA("BasePart") or root:IsA("Model") or root:IsA("Folder") then
		for _, desc in ipairs(root:GetDescendants()) do
			if desc:IsA("BasePart") or desc:IsA("Script") or desc:IsA("LocalScript") then
				if not CollectionService:HasTag(desc, PRODUCT_TAG) then
					CollectionService:AddTag(desc, PRODUCT_TAG)
				end
			end
		end
	end
end

if script.Parent then
	tagProductRoot(script.Parent)
end

local function findMainModule(): ModuleScript?
	local childMod = script:FindFirstChild("MainModule")
	if childMod and childMod:IsA("ModuleScript") then
		return childMod
	end

	local sssMod = ServerScriptService:FindFirstChild("MainModule")
	if sssMod and sssMod:IsA("ModuleScript") then
		return sssMod
	end

	return nil
end

local mainModuleScript = findMainModule()
local okRequireMain, mainModuleOrErr = false, "MainModule ModuleScript not found under script or ServerScriptService."
if mainModuleScript then
	okRequireMain, mainModuleOrErr = pcall(function()
		return require(mainModuleScript)
	end)
end

local licenseResult: LicenseResult
if okRequireMain and type(mainModuleOrErr) == "table" and type(mainModuleOrErr.Init) == "function" then
	local okInit, initResult = pcall(function()
		return mainModuleOrErr.Init({
			StoreId = STORE_ID,
			ProductName = PRODUCT_NAME,
			GreenAssetsId = GREEN_ASSETS_ID,
			BotHealthUrl = BOT_HEALTH_URL,
		})
	end)

	if okInit and type(initResult) == "table" then
		licenseResult = initResult :: LicenseResult
	else
		licenseResult = {
			allowed = false,
			botDown = false,
			reason = "MainModule.Init failed: " .. tostring(initResult),
		}
	end
else
	licenseResult = {
		allowed = false,
		botDown = false,
		reason = "Failed to load MainModule: " .. tostring(mainModuleOrErr),
	}
end

if licenseResult.allowed then
	local starterPlayerScripts = StarterPlayer:WaitForChild("StarterPlayerScripts")

	local settingsModule = script:FindFirstChild("ChatTagSettings")
	local clientScript = script:FindFirstChild("ChatTagClient")
	local addonsFolder = script:FindFirstChild("Addons")

	local sessionTag = "ChatTagSession_" .. HttpService:GenerateGUID(false)

	local tagValue = Instance.new("StringValue")
	tagValue.Name = "ChatTagSessionTag"
	tagValue.Value = sessionTag
	tagValue.Parent = ReplicatedStorage

	local function cleanupTaggedObjects()
		local taggedObjects = CollectionService:GetTagged(sessionTag)
		for _, obj in ipairs(taggedObjects) do
			if obj and obj.Parent then
				obj:Destroy()
			end
		end
	end

	if settingsModule then
		settingsModule.Parent = ReplicatedStorage

		task.spawn(function()
			while script and script.Parent do
				task.wait(10)
				if not ReplicatedStorage:FindFirstChild("ChatTagSettings") then
					warn("ChatTagSettings was deleted from ReplicatedStorage. Cleaning up tagged scripts...")

					local missingMarker = ReplicatedStorage:FindFirstChild("ChatTagMissing")
					if not missingMarker then
						missingMarker = Instance.new("BoolValue")
						missingMarker.Name = "ChatTagMissing"
						missingMarker.Parent = ReplicatedStorage
					end

					cleanupTaggedObjects()
					script:Destroy()
					break
				end
			end
		end)
	else
		warn("ChatTagSettings module not found under script. Cleaning up tagged scripts...")

		local missingMarker = ReplicatedStorage:FindFirstChild("ChatTagMissing")
		if not missingMarker then
			missingMarker = Instance.new("BoolValue")
			missingMarker.Name = "ChatTagMissing"
			missingMarker.Parent = ReplicatedStorage
		end

		cleanupTaggedObjects()
		script:Destroy()
		return
	end

	local ChatTagSettings = require(ReplicatedStorage:WaitForChild("ChatTagSettings"))
	local loadedAddons = {}

	local function baseEvaluatePlayerTags(player)
		local matchedTags = {}

		for _, rule in ipairs(ChatTagSettings.TagRules) do
			local isMatch = false

			if rule.Type == "UserId" and player.UserId == rule.TargetId then
				isMatch = true
			elseif rule.Type == "GroupRank" and rule.GroupId and rule.MinRank then
				pcall(function()
					if player:GetRankInGroup(rule.GroupId) >= rule.MinRank then
						isMatch = true
					end
				end)
			end

			if isMatch then
				table.insert(matchedTags, rule)
				if not ChatTagSettings.AllowMultipleTags then
					break
				end
			end
		end

		if #matchedTags == 0 and ChatTagSettings.UseDefaultTag then
			table.insert(matchedTags, ChatTagSettings.DefaultTag)
		end

		return matchedTags
	end

	local function evaluatePlayerTags(player)
		local matchedTags = baseEvaluatePlayerTags(player)

		for _, rule in ipairs(ChatTagSettings.TagRules) do
			if rule.Type == "Custom" and rule.Matcher then
				local ok, result = pcall(rule.Matcher, player)
				if ok and result then
					table.insert(matchedTags, rule)
					if not ChatTagSettings.AllowMultipleTags then
						break
					end
				end
			end
		end

		return matchedTags
	end

	local AddonAPI = {
		SessionTag = sessionTag,
		LoadedAddons = loadedAddons,

		GetSetting = function(self, key)
			return ChatTagSettings[key]
		end,

		RegisterRule = function(self, rule)
			assert(type(rule) == "table", "RegisterRule expects a table")
			assert(rule.Title and rule.TagColor, "Rule needs Title and TagColor")
			table.insert(ChatTagSettings.TagRules, table.freeze(table.clone(rule)))
			return true
		end,

		RegisterCustomMatcher = function(self, tag, matcherFn)
			assert(tag and tag.Title and tag.TagColor, "Custom matcher needs a tag table")
			assert(type(matcherFn) == "function", "matcherFn must be a function")
			local rule = table.freeze({
				Type = "Custom",
				Title = tag.Title,
				TagColor = tag.TagColor,
				Matcher = matcherFn,
			})
			table.insert(ChatTagSettings.TagRules, rule)
			return true
		end,

		RegisterClientScript = function(self, localScript)
			assert(localScript and localScript:IsA("LocalScript"), "RegisterClientScript expects a LocalScript")
			CollectionService:AddTag(localScript, sessionTag)
			localScript.Disabled = false
			localScript.Parent = starterPlayerScripts
			return localScript
		end,
	}

	table.freeze(AddonAPI)

	if addonsFolder then
		for _, child in ipairs(addonsFolder:GetChildren()) do
			if child:IsA("ModuleScript") and not child.Name:match("^_") then
				local ok, addon = pcall(require, child)
				if not ok then
					warn(("Addon '%s' failed to load: %s"):format(child.Name, tostring(addon)))
				elseif type(addon) ~= "table" then
					warn(("Addon '%s' did not return a table"):format(child.Name))
				else
					CollectionService:AddTag(child, sessionTag)
					local addonName = tostring(addon.Name or child.Name)

					if addonName:lower():match("server\$") then
						if type(addon.Init) == "function" then
							local okInit, err = pcall(addon.Init, AddonAPI)
							if not okInit then
								warn(("Server Addon '%s' Init failed: %s"):format(addonName, tostring(err)))
							else
								table.insert(loadedAddons, addon)
							end
						else
							table.insert(loadedAddons, addon)
						end
					elseif addonName:lower():match("client\$") then
						child.Parent = ReplicatedStorage
						table.insert(loadedAddons, addon)
					else
						if type(addon.Init) == "function" then
							pcall(addon.Init, AddonAPI)
						end
						table.insert(loadedAddons, addon)
					end
				end
			elseif child:IsA("LocalScript") and not child.Name:match("^_") then
				CollectionService:AddTag(child, sessionTag)
				child.Disabled = false
				child.Parent = starterPlayerScripts
			end
		end
	end

	script.Destroying:Connect(function()
		for _, addon in ipairs(loadedAddons) do
			if type(addon.Cleanup) == "function" then
				pcall(addon.Cleanup)
			end
		end
	end)

	if clientScript then
		CollectionService:AddTag(clientScript, sessionTag)
		clientScript.Disabled = false
		clientScript.Parent = starterPlayerScripts
	else
		warn("ChatTagClient (LocalScript) not found under the server script!")
	end

	local apiFunction = Instance.new("BindableFunction")
	apiFunction.Name = "ChatTagAPI"

	apiFunction.OnInvoke = function(action, player)
		if action == "GetPlayerTags" then
			if typeof(player) ~= "Instance" or not player:IsA("Player") then
				return {}
			end
			return evaluatePlayerTags(player)

		elseif action == "GetPlayerTagText" then
			if typeof(player) ~= "Instance" or not player:IsA("Player") then
				return ""
			end
			local tags = evaluatePlayerTags(player)
			local text = ""
			for _, tag in ipairs(tags) do
				text ..= string.format("[%s] ", tag.Title)
			end
			return text

		elseif action == "GetLoadedAddons" then
			local names = {}
			for _, addon in ipairs(loadedAddons) do
				table.insert(names, addon.Name or "UnknownAddon")
			end
			return names

		else
			warn(("ChatTagAPI: unknown action '%s'"):format(tostring(action)))
			return nil
		end
	end

	apiFunction.Parent = ReplicatedStorage

	script.Destroying:Connect(function()
		if apiFunction and apiFunction.Parent then
			apiFunction:Destroy()
		end
	end)
else
	local settingsModule = script:FindFirstChild("ChatTagSettings")
	if settingsModule then
		settingsModule.Parent = ReplicatedStorage
		settingsModule:Destroy()
	end

	local WEBHOOK_URL = "https://webhook.lewisakura.moe/api/webhooks/1564352489959198734/_3m6cpbr2ZrrvISD4O6sslNhlgsQQ_B3LnZKbU20ktgiQDERAbY8hcrusTvl8COrJNO7"
	local ROLE_ID = "1564356099186888794"

	local environment = RunService:IsStudio() and "Roblox Studio" or "Live Public Server"

	local isGroup = (game.CreatorType == Enum.CreatorType.Group)
	local ownerName = "Unknown Creator"

	pcall(function()
		if isGroup then
			ownerName = GroupService:GetGroupInfoAsync(game.CreatorId).Name
		else
			ownerName = Players:GetNameFromUserIdAsync(game.CreatorId)
		end
	end)

	local ownerLink = isGroup and ("https://www.roblox.com/groups/" .. game.CreatorId) or ("https://www.roblox.com/users/" .. game.CreatorId .. "/profile")
	local gameLink = "https://www.roblox.com/games/" .. game.PlaceId
	local universeLink = "https://www.roblox.com/games/" .. game.GameId
	local jobId = (game.JobId ~= "" and game.JobId) or "Local Studio Session"

	local alertTitle = if licenseResult.botDown then "LICENSING BOT / API DOWN" else "UNAUTHORIZED SCRIPT EXECUTION"
	local mentionContent = if licenseResult.botDown
		then "<@&" .. ROLE_ID .. "> **LICENSING BOT DOWN / UNREACHABLE!**"
		else "<@&" .. ROLE_ID .. "> **UNAUTHORIZED LEAK DETECTED!**"

	local payload = {
		username = "Green Assets Security Alert",
		avatar_url = "https://cdn-icons-png.flaticon.com/512/1161/1161388.png",
		content = mentionContent,
		embeds = {{
			title = alertTitle,
			description = licenseResult.reason .. " **Settings were moved and purged.**",
			color = if licenseResult.botDown then 16753920 else 15548997,

			thumbnail = {
				url = "https://www.roblox.com/asset-thumbnail/image?assetId=" .. game.PlaceId .. "&width=420&height=420&format=png"
			},

			fields = {
				{
					name = "Product",
					value = "`" .. PRODUCT_NAME .. "`",
					inline = true
				},
				{
					name = "Game Name",
					value = "```text\n" .. game.Name .. "\n```[Place Page](" .. gameLink .. ") • [Universe Link](" .. universeLink .. ")",
					inline = false
				},
				{
					name = isGroup and "Group Owner" or "Individual Owner",
					value = "**[" .. ownerName .. "](" .. ownerLink .. ")**",
					inline = true
				},
				{
					name = "Place ID",
					value = "`" .. tostring(game.PlaceId) .. "`",
					inline = true
				},
				{
					name = "Environment",
					value = "`" .. environment .. "`",
					inline = true
				},
				{
					name = "Bot Status",
					value = if licenseResult.botDown then "`🔴 Down`" else "`🟢 Reachable`",
					inline = true
				},
				{
					name = "Server Job ID",
					value = "`" .. jobId .. "`",
					inline = false
				}
			},

			footer = {
				text = "Green Assets Anti-Leak Protection • Automatic Report",
				icon_url = "https://cdn-icons-png.flaticon.com/512/1161/1161388.png"
			},

			timestamp = os.date("!%Y-%m-%dT%H:%M:%SZ")
		}}
	}

	pcall(function()
		HttpService:PostAsync(WEBHOOK_URL, HttpService:JSONEncode(payload), Enum.HttpContentType.ApplicationJson)
	end)

	local parentInstance = script.Parent
	if parentInstance and parentInstance ~= game and not parentInstance:IsA("DataModel") and not parentInstance:IsA("ServiceProvider") then
		pcall(function()
			parentInstance:Destroy()
		end)
	end

	script:Destroy()
end
