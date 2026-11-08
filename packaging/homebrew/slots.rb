class Slots < Formula
  desc "Isolated parallel copies of a multi-repo Docker Compose project"
  homepage "https://github.com/juanmespina/slots"
  url "https://github.com/juanmespina/slots/releases/download/v#{version}/slots-#{version}.tgz"
  version "0.1.0"
  sha256 "REPLACE_WITH_SHA256_OF_THE_TARBALL"
  license "Apache-2.0"

  depends_on "node"

  def install
    system "npm", "install", *std_npm_args
    bin.install_symlink libexec.glob("bin/*")
  end

  test do
    assert_match "Usage: slots", shell_output("#{bin}/slots --help")
  end
end
