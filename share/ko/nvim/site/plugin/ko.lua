if vim.g.loaded_ko then return end
vim.g.loaded_ko = true

for _, action in ipairs({ "send", "add" }) do
  vim.api.nvim_create_user_command(action == "send" and "KSend" or "KAdd", function(opts)
    require("ko")[action](opts)
  end, { nargs = "*", range = true })
end
vim.api.nvim_create_user_command("KSubmit", function() require("ko").submit() end, {})
vim.api.nvim_create_user_command("KSetAgent", function() require("ko").pick() end, {})
