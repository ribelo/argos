{
  description = "argos: headless, window-centric virtual Wayland WM for AI agents";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    bwl.url = "github:ribelo/bwl/8275bc8ce3c4924cd5378f5016349cb6550e4cef";
    bwl.inputs.nixpkgs.follows = "nixpkgs";
  };

  outputs =
    {
      self,
      nixpkgs,
      bwl,
      ...
    }:
    let
      system = "x86_64-linux";
      pkgs = import nixpkgs { inherit system; };
      blood = bwl.packages.${system}.blood;
    in
    {
      devShells.${system}.default = pkgs.mkShellNoCC {
        hardeningDisable = [ "fortify" ];
        BLOOD_TOOLCHAIN = "local";
        packages = [
          blood
          pkgs.clang
          pkgs.pkg-config
          pkgs.wayland
          pkgs.wayland-scanner
          pkgs.wayland-protocols
          pkgs.wlr-protocols
          pkgs.wayland-utils
          pkgs.dbus
          pkgs.foot
        ];

        BWL_WAYLAND_XML = "${pkgs.wayland-scanner}/share/wayland/wayland.xml";
        BWL_WAYLAND_PROTOCOLS_DIR = "${pkgs.wayland-protocols}/share/wayland-protocols";
        BWL_WLR_PROTOCOLS_DIR = "${pkgs.wlr-protocols}/share/wlr-protocols";
      };
    };
}
