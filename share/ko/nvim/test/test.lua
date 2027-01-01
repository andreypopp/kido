local ok, err = pcall(function()
  vim.opt.runtimepath:prepend(vim.env.KO_NVIM_SITE)
  vim.cmd("runtime plugin/ko.lua")
  local work = vim.env.KO_NVIM_TEST
  local notices = {}
  vim.notify = function(text) notices[#notices + 1] = text end
  local function write(name, text) vim.fn.writefile(vim.split(text, "\n", { plain = true }), work .. "/" .. name) end
  local function read(name) return table.concat(vim.fn.readfile(work .. "/" .. name), "\n") end
  local function wait(predicate)
    assert(vim.wait(5000, predicate, 10), "timeout: " .. table.concat(notices, "; "))
  end
  local function sent(n)
    wait(function() return #notices >= n end)
    assert(notices[n]:match("^sent to"), notices[n])
  end
  write("source.txt", "one\ntwo\nthree")
  vim.cmd.edit(work .. "/source.txt")
  vim.cmd("normal! gg0vjl\027")
  vim.cmd("1,2KSend explain @basename")
  sent(1)
  assert(read("args.1") == "prompt")
  local expected = "explain source.txt\n\n" .. vim.api.nvim_buf_get_name(0) .. ":1-2:\n```\none\ntwo\n```"
  assert(read("stdin.1") == expected, vim.inspect({ actual = read("stdin.1"), expected = expected }))
  local picked = 0
  vim.ui.select = function(items, _, callback)
    picked = picked + 1
    assert(#items == 1)
    assert(items[1].label == "@helper — other")
    callback(items[1])
  end
  write("layout", vim.json.encode({
    layout = { sessions = {
      { windows = { { name = "elsewhere", tree = { pane = "pane_4" } } }, floats = {} },
      { windows = { { name = "editor", tree = { children = { { pane = "pane_5" } } } },
        { name = "other", tree = { pane = "pane_2" } } }, floats = { { pane = "pane_1" }, { pane = "pane_3" } } },
    } },
    panes = {
      { id = "pane_2", title = "helper", vars = { ["koa.name"] = "helper" }, status = { kind = { pane = { type = "koa_agent" } } } },
      { id = "pane_3", title = "dead", dead = {}, status = { kind = { pane = { type = "some_agent" } } } },
      { id = "pane_4", title = "wrong session", status = { kind = { pane = { type = "agent" } } } },
    },
  }))
  write("code.2", "5")
  vim.cmd("KSend choose")
  sent(2)
  assert(picked == 1)
  assert(read("args.3") == "api\n/layout")
  assert(read("args.4") == "prompt\n--target\npane_2")
  vim.cmd("KSend again")
  sent(3)
  assert(read("args.5") == "prompt\n--target\npane_2")
  write("code.6", "1")
  vim.cmd("KSend fallback")
  wait(function() return #notices >= 5 end)
  assert(notices[5]:match("^sent to"))
  assert(read("args.6") == "prompt\n--target\npane_2")
  assert(read("args.7") == "prompt")
  vim.cmd("KAdd first")
  wait(function() return #notices >= 6 end)
  vim.cmd("KAdd second")
  wait(function() return #notices >= 7 end)
  local buf = vim.fn.bufnr("ko://prompt")
  assert(table.concat(vim.api.nvim_buf_get_lines(buf, 0, -1, false), "\n") == "first\n\n---\n\nsecond")
  local mapped = false
  for _, mapping in ipairs(vim.api.nvim_buf_get_keymap(buf, "n")) do
    if mapping.lhs == "<CR>" then mapped = true end
  end
  assert(mapped, "missing prompt buffer mapping")
  vim.cmd("KSubmit")
  sent(8)
  assert(read("args.8") == "prompt")
  assert(read("stdin.8") == "first\n\n---\n\nsecond")
  assert(not vim.api.nvim_buf_is_valid(buf))

  vim.cmd("KSetAgent")
  wait(function() return picked == 2 end)
  local system = vim.system
  local pending, calls = nil, {}
  vim.system = function(argv, opts, callback)
    if argv[1] ~= "ko" or argv[2] ~= "prompt" then return system(argv, opts, callback) end
    calls[#calls + 1] = argv
    pending = callback
    return {}
  end
  local function complete(code, stderr)
    local callback = pending
    pending = nil
    callback({ code = code, stderr = stderr or "", stdout = "" })
  end
  vim.cmd("KSend transient")
  wait(function() return pending ~= nil end)
  local n = #notices
  complete(1, "transport failed")
  wait(function() return #notices > n end)
  assert(#calls == 1 and pending == nil)
  vim.cmd("KSend retained")
  wait(function() return pending ~= nil end)
  assert(calls[2][3] == "--target")
  n = #notices
  complete(0)
  wait(function() return #notices > n end)

  vim.cmd("KAdd original")
  wait(function() return vim.fn.bufnr("ko://prompt") ~= -1 end)
  buf = vim.fn.bufnr("ko://prompt")
  vim.cmd("KSubmit")
  assert(pending ~= nil)
  n = #notices
  vim.cmd("KSubmit")
  assert(notices[#notices] == "Prompt submission is in progress")
  assert(#calls == 3)
  vim.api.nvim_buf_set_lines(buf, 0, -1, false, { "edited" })
  complete(0)
  wait(function() return #notices >= n + 3 end)
  assert(vim.api.nvim_buf_is_valid(buf))
  assert(notices[#notices] == "Prompt buffer changed; kept the buffer")
  vim.cmd("KSubmit")
  n = #notices
  complete(0)
  wait(function() return #notices > n end)
  assert(not vim.api.nvim_buf_is_valid(buf))

  vim.cmd("KSend gone")
  wait(function() return pending ~= nil end)
  complete(1, "pane_2 is no live agent")
  wait(function() return pending ~= nil end)
  assert(#calls[#calls] == 2)
  complete(5)
  wait(function() return pending ~= nil end)
  assert(picked == 3 and calls[#calls][3] == "--target")
  n = #notices
  complete(1, "pane_2 is no live agent")
  wait(function() return #notices > n end)
  assert(pending == nil and picked == 3)
  vim.cmd("KSend cleared")
  wait(function() return pending ~= nil end)
  assert(#calls[#calls] == 2)
  n = #notices
  complete(0)
  wait(function() return #notices > n end)
  vim.system = system
end)
if not ok then
  io.stderr:write(tostring(err) .. "\n")
  vim.cmd("cquit 1")
else
  print("PASS ko Neovim plugin")
  vim.cmd("qa!")
end
