--!strict
local HttpService = game:GetService("HttpService")
local GroupService = game:GetService("GroupService")
local RunService = game:GetService("RunService")
local CollectionService = game:GetService("CollectionService")

local GreenAssets = {}
GreenAssets.__index = GreenAssets

local BASE_URL = "https://green-assets-licence.onrender.com"
local API_SECRET = "e3b994af8365f91b450c0a4238355da5" -- Keep server-side only
local DEFAULT_CACHE_TTL = 120
local MAX_RETRIES = 4
local BASE_RETRY_DELAY = 2

export type WhitelistOptions = {
	BlockStudio: boolean?,
	DestroyOnDeny: boolean?,
	Target: Instance?,
	AssetName: string?,
	UserId: number?,
	TtlSeconds: number?,
	NotifyOwner: boolean?,
}

local ownedCache: { [number]: { ids: { [string]: boolean }, expiresAt: number } } = {}
local inflight: { [number]: boolean } = {}
local catalogCache: { byId: { [string]: any }, byLowerName: { [string]: string }, expiresAt: number }? = nil
local groupOwnerCache: { [number]: number } = {}

local function trim(str: string): string
	return string.match(str, "^%s*(.-)%s*\$") or ""
end

local function toSlug(value: string): string
	local lower = string.lower(trim(value))
	local slug = string.gsub(lower, "[^a-z0-9]+", "-")
	slug = string.gsub(slug, "^%-+", "")
	slug = string.gsub(slug, "%-+\$", "")
	return slug
end

local function isUniqueProductId(value: string): boolean
	return string.match(string.lower(value), "^st_[a-f0-9]+_prd_[a-f0-9]+\$") ~= nil
end

local function fetchCatalog()
	local now = os.clock()
	if catalogCache and now < catalogCache.expiresAt then
		return catalogCache
	end

	local ok, response = pcall(function()
		return HttpService:RequestAsync({
			Url = BASE_URL .. "/catalog",
			Method = "GET",
			Headers = {
				["Authorization"] = "Bearer " .. API_SECRET,
			},
		})
	end)

	if ok and type(response) == "table" and response.StatusCode == 200 then
		local decodedOk, decoded = pcall(function()
			return HttpService:JSONDecode(response.Body)
		end)
		if decodedOk and type(decoded) == "table" and type(decoded.products) == "table" then
			local byId: { [string]: any } = {}
			local byLowerName: { [string]: string } = {}
			for pid, meta in pairs(decoded.products) do
				local idStr = tostring(pid)
				byId[idStr] = meta
				byId[string.lower(idStr)] = meta
				if type(meta) == "table" and type(meta.name) == "string" and meta.name ~= "" then
					byLowerName[string.lower(trim(meta.name))] = idStr
				end
			end
			catalogCache = {
				byId = byId,
				byLowerName = byLowerName,
				expiresAt = os.clock() + DEFAULT_CACHE_TTL,
			}
			return catalogCache
		end
	end

	return catalogCache
end

function GreenAssets:ResolveProductId(productNameOrId: string): (string, string?)
	local trimmed = trim(productNameOrId)
	if trimmed == "" then
		return "", nil
	end

	local catalog = fetchCatalog()
	if catalog then
		local meta = catalog.byId[trimmed] or catalog.byId[string.lower(trimmed)]
		if meta then
			return tostring(meta.product_id or trimmed), meta.store_id
		end
		local matchedId = catalog.byLowerName[string.lower(trimmed)]
		if matchedId then
			local matchedMeta = catalog.byId[matchedId]
			return matchedId, matchedMeta and matchedMeta.store_id or nil
		end
	end

	if isUniqueProductId(trimmed) then
		local storePrefix = string.match(string.lower(trimmed), "^(st_[a-f0-9]+)_prd_")
		return string.lower(trimmed), storePrefix
	end

	return trimmed, nil
end

function GreenAssets:ResolveGameOwnerId(): number?
	if game.CreatorType == Enum.CreatorType.User then
		return game.CreatorId
	elseif game.CreatorType == Enum.CreatorType.Group then
		local groupId = game.CreatorId
		if groupOwnerCache[groupId] then
			return groupOwnerCache[groupId]
		end

		local ok, groupInfo = pcall(function()
			return GroupService:GetGroupInfoAsync(groupId)
		end)

		if ok and groupInfo and groupInfo.Owner and groupInfo.Owner.Id then
			local ownerId = tonumber(groupInfo.Owner.Id)
			if ownerId then
				groupOwnerCache[groupId] = ownerId
				return ownerId
			end
		end
	end
	return nil
end

local function fetchOwnedProducts(robloxUserId: number): ({ [string]: boolean }?, string)
	local url = ("%s/owned?roblox_user_id=%d"):format(BASE_URL, robloxUserId)

	for attempt = 1, MAX_RETRIES do
		local ok, response = pcall(function()
			return HttpService:RequestAsync({
				Url = url,
				Method = "GET",
				Headers = {
					["Authorization"] = "Bearer " .. API_SECRET,
				},
			})
		end)

		if ok and type(response) == "table" and response.StatusCode == 200 then
			local decodedOk, decoded = pcall(function()
				return HttpService:JSONDecode(response.Body)
			end)
			if decodedOk and type(decoded) == "table" and type(decoded.product_ids) == "table" then
				local map: { [string]: boolean } = {}
				for _, pid in ipairs(decoded.product_ids) do
					local clean = trim(tostring(pid))
					if clean ~= "" then
						map[clean] = true
						map[string.lower(clean)] = true
						local slug = toSlug(clean)
						if slug ~= "" then
							map[slug] = true
						end
					end
				end
				return map, "verified"
			end
		end

		if attempt < MAX_RETRIES then
			task.wait(BASE_RETRY_DELAY * (2 ^ (attempt - 1)))
		end
	end

	return nil, "api_unreachable"
end

local function matchesOwnedMap(ownedMap: { [string]: boolean }?, rawInput: string, resolvedId: string): boolean
	if not ownedMap then
		return false
	end

	local candidates = {
		rawInput,
		string.lower(rawInput),
		toSlug(rawInput),
		resolvedId,
		string.lower(resolvedId),
		toSlug(resolvedId),
	}

	for _, key in ipairs(candidates) do
		if key ~= "" and ownedMap[key] == true then
			return true
		end
	end

	return false
end

local function handleDeny(productId: string, reason: string, options: WhitelistOptions)
	warn(("[GreenAssets] Access denied for '%s' (reason: %s)."):format(productId, reason))

	if options.DestroyOnDeny ~= true then
		return
	end

	local target = options.Target
	if target and target.Parent and target ~= game and target.Parent ~= game then
		pcall(function()
			target:Destroy()
		end)
	end

	for _, inst in ipairs(CollectionService:GetTagged("LicensedAsset_" .. productId)) do
		pcall(function()
			inst:Destroy()
		end)
	end

	if options.AssetName and options.AssetName ~= "" then
		for _, desc in ipairs(game:GetDescendants()) do
			if desc.Name == options.AssetName and desc.Parent then
				pcall(function()
					desc:Destroy()
				end)
			end
		end
	end
end

function GreenAssets:Whitelist(storeId: string, productNameOrId: string, options: WhitelistOptions?): boolean
	local opts: WhitelistOptions = {
		BlockStudio = if options and options.BlockStudio ~= nil then options.BlockStudio else false,
		DestroyOnDeny = if options and options.DestroyOnDeny ~= nil then options.DestroyOnDeny else true,
		Target = if options and options.Target ~= nil then options.Target else nil,
		AssetName = if options then options.AssetName else nil,
		UserId = if options then options.UserId else nil,
		TtlSeconds = if options then options.TtlSeconds else nil,
		NotifyOwner = if options and options.NotifyOwner ~= nil then options.NotifyOwner else true,
	}

	local targetUserId = opts.UserId or self:ResolveGameOwnerId()

	if opts.BlockStudio == true and RunService:IsStudio() then
		handleDeny(productNameOrId, "studio_blocked", opts)
		return false
	end

	local resolvedProductId, actualStoreId = self:ResolveProductId(productNameOrId)
	if resolvedProductId == "" then
		handleDeny(productNameOrId, "invalid_product_id", opts)
		return false
	end

	local cleanStoreId = string.lower(trim(storeId))
	if cleanStoreId ~= "" and actualStoreId and string.lower(actualStoreId) ~= cleanStoreId then
		handleDeny(resolvedProductId, "store_id_mismatch", opts)
		return false
	end

	if not targetUserId then
		handleDeny(resolvedProductId, "missing_creator_id", opts)
		return false
	end

	local ttl = opts.TtlSeconds or DEFAULT_CACHE_TTL
	local now = os.clock()

	local valid: boolean? = nil
	local denyReason = "not_owned"

	local cached = ownedCache[targetUserId]
	if cached and now < cached.expiresAt then
		valid = matchesOwnedMap(cached.ids, productNameOrId, resolvedProductId)
		denyReason = "not_owned (cached)"
	elseif inflight[targetUserId] then
		local waited = 0
		while inflight[targetUserId] and waited < 15 do
			waited += task.wait(0.1)
		end
		local updated = ownedCache[targetUserId]
		if updated then
			valid = matchesOwnedMap(updated.ids, productNameOrId, resolvedProductId)
			denyReason = "not_owned (coalesced)"
		end
	else
		inflight[targetUserId] = true
		local ownedMap, reason = fetchOwnedProducts(targetUserId)
		inflight[targetUserId] = nil

		if ownedMap ~= nil then
			ownedCache[targetUserId] = {
				ids = ownedMap,
				expiresAt = os.clock() + ttl,
			}
			valid = matchesOwnedMap(ownedMap, productNameOrId, resolvedProductId)
			denyReason = "not_owned"
		elseif cached then
			valid = matchesOwnedMap(cached.ids, productNameOrId, resolvedProductId)
			denyReason = "not_owned (stale)"
		else
			denyReason = reason
		end
	end

	if valid == true then
		return true
	end

	handleDeny(productNameOrId, denyReason, opts)
	return false
end

return GreenAssets
