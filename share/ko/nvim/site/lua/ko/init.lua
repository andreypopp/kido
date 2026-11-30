local M = {}
local target
local submitting = {}
local buffer_name = "ko://prompt"

local function notify(text, level)
  vim.notify(text, level or vim.log.levels.ERROR)
end

local function run(argv, stdin, callback)
  local ok, err = pcall(vim.system, argv, { text = true, stdin = stdin }, function(result)
    vim.schedule(function() callback(result) end)
  end)
  if not ok then vim.schedule(function() callback({ code = 1, stderr = tostring(err) }) end) end
end

local function panes(node, ids)
  if not node then return end
  if node.pane then ids[node.pane] = true end
  for _, child in ipairs(node.children or {}) do panes(child, ids) end
end

function M.pick(callback, cancelled)
  if not vim.env.KO_PANE or vim.env.KO_PANE == "" then
    notify("KO_PANE is not set")
    if cancelled then cancelled() end
    return
  end
  run({ "ko", "api", "/layout" }, nil, function(result)
    if result.code ~= 0 then notify(result.stderr); if cancelled then cancelled() end; return end
    local ok, data = pcall(vim.json.decode, result.stdout)
    if not ok then notify("Invalid ko layout: " .. tostring(data)); if cancelled then cancelled() end; return end
    local windows
    for _, session in ipairs(data.layout.sessions) do
      local ids = {}
      for _, window in ipairs(session.windows) do
        panes(window.tree, ids)
        for _, float in ipairs(window.floats or {}) do ids[float.pane] = true end
      end
      if ids[vim.env.KO_PANE] then windows = session.windows; break end
    end
    local names = {}
    for _, window in ipairs(windows or {}) do
      local ids = {}
      panes(window.tree, ids)
      for _, float in ipairs(window.floats or {}) do ids[float.pane] = true end
      for id in pairs(ids) do names[id] = window.name end
    end
    local choices = {}
    for _, pane in ipairs(data.panes) do
      local kind = pane.status and pane.status.kind and pane.status.kind.pane
      if names[pane.id] and pane.id ~= vim.env.KO_PANE
          and (pane.dead == nil or pane.dead == vim.NIL) and kind
          and (kind.type == "koa_agent" or kind.type == "some_agent" or kind.type == "agent") then
        local name = kind.name or pane.title
        if kind.type == "koa_agent" and type(pane.vars["koa.name"]) == "string" then
          name = "@" .. pane.vars["koa.name"]
        end
        choices[#choices + 1] = { id = pane.id, label = name .. " — " .. names[pane.id] }
      end
    end
    if #choices == 0 then notify("No live agents in this session"); if cancelled then cancelled() end; return end
    vim.ui.select(choices, { prompt = "Ko agent:", format_item = function(item) return item.label end }, function(choice)
      vim.schedule(function()
        if choice then target = choice; if callback then callback() end
        elseif cancelled then cancelled() end
      end)
    end)
  end)
end

local function send(text, success, finished)
  local function done() if finished then finished() end end
  if not vim.env.KO_PANE or vim.env.KO_PANE == "" then notify("KO_PANE is not set"); done(); return end
  local picked = false
  local function dispatch(associated)
    local argv = { "ko", "prompt" }
    if associated then vim.list_extend(argv, { "--target", associated.id }) end
    run(argv, text, function(result)
      if result.code == 0 then
        notify("sent to " .. (associated and associated.label or "agent"), vim.log.levels.INFO)
        if success then success() end
        done()
      elseif associated then
        notify(result.stderr ~= "" and result.stderr or "Agent is unavailable")
        if picked then
          target = nil
          done()
        elseif result.code == 1 and (result.stderr or ""):find("is no live agent", 1, true) then
          target = nil
          dispatch(nil)
        else done() end
      elseif not picked and (result.code == 4 or result.code == 5) then
        picked = true
        M.pick(function() dispatch(target) end, done)
      else
        notify(result.stderr)
        done()
      end
    end)
  end
  dispatch(target)
end

local function prompt(opts, callback)
  local path = vim.api.nvim_buf_get_name(0)
  local file = vim.bo.buftype == "" and vim.fn.filereadable(path) == 1
  local selection
  if opts.range > 0 then
    selection = table.concat(vim.api.nvim_buf_get_lines(0, opts.line1 - 1, opts.line2, false), "\n")
  end
  local function build(input)
    if input == nil then return end
    local function finish(relative)
      local text = input
      if selection and selection ~= "" then
        text = text .. "\n\n" .. relative .. ":" .. opts.line1 .. (opts.line2 == opts.line1 and "" or "-" .. opts.line2) .. ":\n```\n" .. selection .. "\n```"
      end
      if file then
        text = text:gsub("()@([%a]+)()", function(start, macro, stop)
          local before, after = text:sub(start - 1, start - 1), text:sub(stop, stop)
          if not before:match("[%w_]") and not after:match("[%w_]") then
            if macro == "basename" then return vim.fn.fnamemodify(relative, ":t") end
            if macro == "filepath" or macro == "filename" or macro == "file" then return relative end
          end
        end)
      end
      if vim.trim(text) == "" then notify("No prompt provided", vim.log.levels.WARN); return end
      callback(text)
    end
    if not file then finish(path); return end
    run({ "git", "-C", vim.fn.fnamemodify(path, ":h"), "rev-parse", "--show-toplevel" }, nil, function(result)
      local root = vim.trim(result.stdout or "")
      finish(result.code == 0 and path:sub(1, #root + 1) == root .. "/" and path:sub(#root + 2) or path)
    end)
  end
  if opts.args == "" then
    vim.ui.input({ prompt = "Ko prompt: " }, function(input) vim.schedule(function() build(input) end) end)
  else build(opts.args) end
end

function M.send(opts) prompt(opts, send) end

function M.add(opts)
  prompt(opts, function(text)
    local buf = vim.fn.bufnr(buffer_name)
    if buf == -1 then
      buf = vim.api.nvim_create_buf(true, true)
      vim.api.nvim_buf_set_name(buf, buffer_name)
      vim.bo[buf].buftype = "nofile"
      vim.bo[buf].filetype = "markdown"
      vim.keymap.set("n", "<CR>", M.submit, { buffer = buf })
    end
    local lines = vim.api.nvim_buf_get_lines(buf, 0, -1, false)
    if #lines == 1 and lines[1] == "" then lines = {} else vim.list_extend(lines, { "", "---", "" }) end
    vim.list_extend(lines, vim.split(text, "\n", { plain = true }))
    vim.api.nvim_buf_set_lines(buf, 0, -1, false, lines)
    notify("added to " .. buffer_name, vim.log.levels.INFO)
  end)
end

function M.submit()
  local buf = vim.fn.bufnr(buffer_name)
  if buf == -1 then notify("No prompt buffer", vim.log.levels.WARN); return end
  if submitting[buf] then notify("Prompt submission is in progress", vim.log.levels.WARN); return end
  local text = table.concat(vim.api.nvim_buf_get_lines(buf, 0, -1, false), "\n")
  if vim.trim(text) == "" then notify("Prompt buffer is empty", vim.log.levels.WARN); return end
  local tick = vim.api.nvim_buf_get_changedtick(buf)
  submitting[buf] = true
  send(text, function()
    if vim.api.nvim_buf_is_valid(buf) then
      if vim.api.nvim_buf_get_changedtick(buf) == tick then vim.api.nvim_buf_delete(buf, { force = true })
      else notify("Prompt buffer changed; kept the buffer", vim.log.levels.WARN) end
    end
  end, function() submitting[buf] = nil end)
end

return M
