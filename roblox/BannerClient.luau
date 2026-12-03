--!strict
local Players = game:GetService("Players")
local ReplicatedStorage = game:GetService("ReplicatedStorage")

local player = Players.LocalPlayer
local playerGui = player:WaitForChild("PlayerGui") :: PlayerGui

local BANNER_HEIGHT = 128
local BOTTOM_CURVE = 64

local function showBanner(text: string, bgColor: Color3, guiName: string)
	local existing = playerGui:FindFirstChild(guiName)
	if existing then
		existing:Destroy()
	end

	local screenGui = Instance.new("ScreenGui")
	screenGui.Name = guiName
	screenGui.ResetOnSpawn = false
	screenGui.IgnoreGuiInset = true
	screenGui.Parent = playerGui

	local clipContainer = Instance.new("Frame")
	clipContainer.Name = "ClipContainer"
	clipContainer.AnchorPoint = Vector2.new(0.5, 0)
	clipContainer.Size = UDim2.new(0, 744, 0, BANNER_HEIGHT)
	clipContainer.Position = UDim2.new(0.5, 0, 0, 0)
	clipContainer.BackgroundTransparency = 1
	clipContainer.ClipsDescendants = true
	clipContainer.Parent = screenGui

	local textLabel = Instance.new("TextLabel")
	textLabel.Name = "StatusLabel"
	textLabel.Text = text
	textLabel.Size = UDim2.new(1, 0, 1, BOTTOM_CURVE)
	textLabel.Position = UDim2.new(0, 0, 0, -BOTTOM_CURVE)
	textLabel.BackgroundTransparency = 0
	textLabel.BackgroundColor3 = bgColor
	textLabel.TextColor3 = Color3.fromRGB(0, 0, 0)
	textLabel.Font = Enum.Font.SourceSansBold
	textLabel.TextScaled = true
	textLabel.Parent = clipContainer

	local uiCorner = Instance.new("UICorner")
	uiCorner.CornerRadius = UDim.new(0, BOTTOM_CURVE)
	uiCorner.Parent = textLabel

	local padding = Instance.new("UIPadding")
	padding.PaddingTop = UDim.new(0, BOTTOM_CURVE + 10)
	padding.PaddingBottom = UDim.new(0, 14)
	padding.PaddingLeft = UDim.new(0, 56)
	padding.PaddingRight = UDim.new(0, 56)
	padding.Parent = textLabel

	task.delay(5, function()
		if screenGui.Parent then
			screenGui:Destroy()
		end
	end)
end

local verifiedRemote = ReplicatedStorage:WaitForChild("GreenAssetsLicenseVerified", 15) :: RemoteEvent?
if verifiedRemote then
	verifiedRemote.OnClientEvent:Connect(function(productName: string)
		showBanner(
			("Green Licence Verified! (%s)"):format(tostring(productName)),
			Color3.fromRGB(22, 163, 74),
			"GreenAssetsVerifiedGui"
		)
	end)
end

local deniedRemote = ReplicatedStorage:WaitForChild("GreenAssetsLicenseDenied", 15) :: RemoteEvent?
if deniedRemote then
	deniedRemote.OnClientEvent:Connect(function(productName: string)
		showBanner(
			("You do not own the Green Licence! (%s)"):format(tostring(productName)),
			Color3.fromRGB(220, 38, 38),
			"GreenAssetsDeniedGui"
		)
	end)
end
