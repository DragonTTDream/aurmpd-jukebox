var path = require('path');
var fs = require('fs');
var webpack = require('webpack');
var HtmlWebpackPlugin = require('html-webpack-plugin');
var CopyWebpackPlugin = require('copy-webpack-plugin');

// 版本号单一来源：仓库根 VERSION（CMake 与 CPack 也读同一个文件）
var APP_VERSION = fs.readFileSync(path.resolve(__dirname, '../../VERSION'), 'utf8').trim();

module.exports = {
  target: "web",
  entry: path.resolve(__dirname, 'js'),
  output: {
    path: path.resolve(__dirname, '../../build', 'htdocs'),
    filename: 'index.js'
  },
  plugins: [
    new webpack.DefinePlugin({
      'process.env': {
        NODE_ENV: JSON.stringify('production')
      },
      '__APP_VERSION__': JSON.stringify(APP_VERSION)
    }),
    // C-06 低占用：moment 的 require.context('./locale') 会把 100+ 语言包全打进群。
    // 官方做法（ContextReplacementPlugin / IgnorePlugin）把动态 require 收窄到界面真用到的语言：
    // 中文界面只用 zh-cn，moment 核心的 en 不走 locale 文件，所以只留 zh-cn 就够。
    new webpack.ContextReplacementPlugin(/moment[\/\\]locale$/, /zh-cn/),
    // C-07 低占用：产物压缩。原配置把整段 UglifyJsPlugin 用 /* */ 注释掉了（993 KB 群就这么上线），
    // 这里恢复它并加 drop_console——58 处 console.* 不再随包上线。
    new webpack.optimize.UglifyJsPlugin({
      compress: {
        warnings: false,
        dead_code: true,
        drop_console: true,
        unused: true,
        collapse_vars: true
      },
      mangle: true,
      output: {
        comments: false
      }
    }),
    new HtmlWebpackPlugin({
      title: 'Aurmpd',
      template: 'src/index.html'
    }),
    new CopyWebpackPlugin([
      {from: 'src/css', to: 'css'},
      {from: 'src/js/jquery-2.2.1.min.js', to: 'js'},
      {from: 'src/js/semantic.min.js', to: 'js'},
      {from: 'README.md'}
    ])
  ],
  module: {
    rules: [
      {
        test: /\.js$/,
        loader: 'babel-loader',
        exclude: /node_modules/,
        options: {
          "plugins": [
            ["transform-react-jsx", { "pragma": "h" }]
          ],
          "presets": ["es2015", "stage-0"]
        }
      }
    ]
  }
};
