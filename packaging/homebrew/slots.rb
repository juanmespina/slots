class Slots < Formula
  desc "Isolated parallel copies of a multi-repo Docker Compose project"
  homepage "https://github.com/juanmespina/slots"
  version "__VERSION__"
  url "https://github.com/juanmespina/slots/releases/download/v__VERSION__/slots-__VERSION__.tgz"
  sha256 "__SHA256__"
  license "Apache-2.0"

  # slots needs Node.js 24 or newer; `node` tracks the newest release (>= 24)
  depends_on "node"

  def install
    system "npm", "install", *std_npm_args
    bin.install_symlink libexec.glob("bin/*")
  end

  test do
    assert_match "Usage: slots", shell_output("#{bin}/slots --help")
  end
end
