--!strict
local HttpService = game:GetService("HttpService")
local Players = game:GetService("Players")
local GroupService = game:GetService("GroupService")
local ReplicatedStorage = game:GetService("ReplicatedStorage")
local ServerScriptService = game:GetService("ServerScriptService")

local DEFAULT_STORE_ID = "st_green_assets_hub"
local DEFAULT_GREEN_ASSETS_ID = 126820649879372
local DEFAULT_BOT_HEALTH_URL = "https://green-assets-licence.onrender.com/health"

local VERIFIED_REMOTE_NAME = "GreenAssetsLicenseVerified"
local DENIED_REMOTE_NAME = "GreenAssetsLicenseDenied"

export type InitOptions = {
	StoreId: string?,
	ProductName: string,
	GreenAssetsId: number?,
	BotHealthUrl: string?,
	BlockStudio: boolean?,
}

export type LicenseResult = {
	allowed: boolean,
	botDown: boolean,
	reason: string,
}

local MainModule = {}

local function getOrCreateRemote(name: string): RemoteEvent?
	local existing = ReplicatedStorage:FindFirstChild(name)
	if existing and existing:IsA("RemoteEvent") then
		return existing
	end

	local ok, created = pcall(function()
		local remote = Instance.new("RemoteEvent")
		remote.Name = name
		remote.Parent = ReplicatedStorage
		return remote
	end)

	return if ok then created else nil
end

local function resolveOwnerId(): number?
	if game.CreatorType == Enum.CreatorType.User then
		return game.CreatorId
	elseif game.CreatorType == Enum.CreatorType.Group then
		local ok, groupInfo = pcall(function()
			return GroupService:GetGroupInfoAsync(game.CreatorId)
		end)
		if ok and groupInfo and groupInfo.Owner and groupInfo.Owner.Id then
			return tonumber(groupInfo.Owner.Id)
		end
	end
	return nil
end

local function notifyOwnerOrPlayers(remote: RemoteEvent?, productName: string)
	if not remote then
		return
	end

	local ownerId = resolveOwnerId()
	if ownerId then
		local ownerPlayer = Players:GetPlayerByUserId(ownerId)
		if ownerPlayer then
			pcall(function()
				remote:FireClient(ownerPlayer, productName)
			end)
		end

		local conn: RBXScriptConnection?
		conn = Players.PlayerAdded:Connect(function(plr: Player)
			if plr.UserId == ownerId then
				pcall(function()
					remote:FireClient(plr, productName)
				end)
				if conn then
					conn:Disconnect()
					conn = nil
				end
			end
		end)

		task.delay(30, function()
			if conn then
				conn:Disconnect()
				conn = nil
			end
		end)
		return
	end

	for _, plr in ipairs(Players:GetPlayers()) do
		pcall(function()
			remote:FireClient(plr, productName)
		end)
	end
end

local function isLicensingBotDown(healthUrl: string): boolean
	local ok, response = pcall(function()
		return HttpService:RequestAsync({
			Url = healthUrl,
			Method = "GET",
		})
	end)

	if not ok or type(response) ~= "table" then
		return true
	end

	local statusCode = tonumber(response.StatusCode) or 0
	return statusCode < 200 or statusCode >= 500
end

local function loadGreenAssets(greenAssetsId: number): (any, string?)
	local childMod = script:FindFirstChild("GreenAssets")
	if childMod and childMod:IsA("ModuleScript") then
		local ok, mod = pcall(require, childMod)
		if ok then
			return mod, nil
		end
		return nil, tostring(mod)
	end

	local sssMod = ServerScriptService:FindFirstChild("GreenAssets")
	if sssMod and sssMod:IsA("ModuleScript") then
		local ok, mod = pcall(require, sssMod)
		if ok then
			return mod, nil
		end
		return nil, tostring(mod)
	end

	local ok, mod = pcall(require, greenAssetsId)
	if ok then
		return mod, nil
	end
	return nil, tostring(mod)
end

function MainModule.Init(options: InitOptions): LicenseResult
	local storeId = options.StoreId or DEFAULT_STORE_ID
	local productName = options.ProductName
	local greenAssetsId = options.GreenAssetsId or DEFAULT_GREEN_ASSETS_ID
	local botHealthUrl = options.BotHealthUrl or DEFAULT_BOT_HEALTH_URL

	local verifiedRemote = getOrCreateRemote(VERIFIED_REMOTE_NAME)
	local deniedRemote = getOrCreateRemote(DENIED_REMOTE_NAME)

	local greenAssets, reqErr = loadGreenAssets(greenAssetsId)
	if type(greenAssets) ~= "table" or type(greenAssets.Whitelist) ~= "function" then
		local botDown = isLicensingBotDown(botHealthUrl)
		warn(("[GreenAssets] Failed to load module (%s). Bot down: %s"):format(tostring(reqErr), tostring(botDown)))
		notifyOwnerOrPlayers(deniedRemote, productName)
		return {
			allowed = false,
			botDown = botDown,
			reason = if botDown
				then "Licensing bot/API is unreachable or down, and GreenAssets module failed to load."
				else "GreenAssets licensing module failed to load.",
		}
	end

	local okWhitelist, isLicensed = pcall(function()
		return greenAssets:Whitelist(storeId, productName, {
			BlockStudio = options.BlockStudio,
			DestroyOnDeny = false,
			NotifyOwner = false,
		})
	end)

	if not okWhitelist then
		local botDown = isLicensingBotDown(botHealthUrl)
		warn(("[GreenAssets] Whitelist check errored (%s). Bot down: %s"):format(tostring(isLicensed), tostring(botDown)))
		notifyOwnerOrPlayers(deniedRemote, productName)
		return {
			allowed = false,
			botDown = botDown,
			reason = if botDown
				then "Licensing bot/API is unreachable or down during license check."
				else "GreenAssets:Whitelist threw a runtime error.",
		}
	end

	if isLicensed == true then
		for _, plr in ipairs(Players:GetPlayers()) do
			if verifiedRemote then
				pcall(function()
					verifiedRemote:FireClient(plr, productName)
				end)
			end
		end
		Players.PlayerAdded:Connect(function(plr: Player)
			if verifiedRemote then
				pcall(function()
					verifiedRemote:FireClient(plr, productName)
				end)
			end
		end)

		return {
			allowed = true,
			botDown = false,
			reason = "verified",
		}
	end

	local botDown = isLicensingBotDown(botHealthUrl)
	if botDown then
		warn("[GreenAssets] License check returned false while licensing bot/API is down.")
		notifyOwnerOrPlayers(deniedRemote, productName)
		return {
			allowed = false,
			botDown = true,
			reason = "Licensing bot/API appears down or unreachable; access denied fail-closed.",
		}
	end

	notifyOwnerOrPlayers(deniedRemote, productName)
	return {
		allowed = false,
		botDown = false,
		reason = "A game without a valid Green Assets license attempted to boot this asset. **Settings were moved and purged.**",
	}
end

return MainModule
