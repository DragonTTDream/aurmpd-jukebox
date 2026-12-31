import {h, Component} from 'preact';
import {UniqueID} from '../util'
import {t} from '../i18n'

export class CoverArt extends Component {
	static defaultProps = {
		id: 0,
		size: 20
	}

	constructor(props, context) {
		super(props, context);

		this.state = {
			error: false
		};

		this.popup = this.popup.bind(this);
	}

	componentWillReceiveProps(nextProps) {
		// 只有图片标识/尺寸/后端实例变化才重置错误态；父组件普通重渲染不重复重试坏图
		if (nextProps.id !== this.props.id || nextProps.size !== this.props.size ||
			nextProps.subsonic !== this.props.subsonic) {
			this.setState({error: false});
		}
	}

	popup() {
		var subsonic = this.props.subsonic;
		if (this.props.events && subsonic && typeof subsonic.getUrl === 'function') this.props.events.publish({
			event: "showImage",
			data: subsonic.getUrl("getCoverArt", {id: this.props.id})
		});
	}

	render() {
		var style = {maxHeight: this.props.size + "px", maxWidth: this.props.size + "px"};

		var subsonic = this.props.subsonic;
		var src = (this.state.error || !subsonic || typeof subsonic.getUrl !== 'function')
			? "css/aurial_200.png"
			: subsonic.getUrl("getCoverArt", {id: this.props.id, size: this.props.size});

		return (
			<img className="ui image" src={src} style={style}
				onClick={this.popup} onError={() => this.setState({error: true})} />
		);
	}
}

export class TabGroup extends Component {
	static defaultProps = {
		tabs: []
	}

	componentDidMount() {
		$('.menu .item').tab();
	}

	render() {
		var tabs = this.props.tabs.map(function (tab) {
			return (
				<Tab key={tab.id} id={tab.id} title={tab.title} active={tab.active} icon={tab.icon} />
			);
		});

		return (
			<div className="ui secondary pointing menu">
				{tabs}
			</div>
		);
	}
}

class Tab extends Component {
	static defaultProps = {
		icon: null,
		active: false
	}

	render() {
		var icon = this.props.icon != null ? <i className={this.props.icon + " icon"}></i> : null;
		return (
			<a className={this.props.active ? "active item" : "item"} data-tab={this.props.id}>
				{icon}
				{this.props.title}
			</a>
		);
	}
}

export class IconMessage extends Component {
	static defaultProps = {
		icon: "info circle",
		type: "info"
	}

	render() {
		return (
			<div className="ui basic segment">
				<div className={"ui icon message " + this.props.type}>
					<i className={this.props.icon + " icon"}></i>
					<div className="content">
						<div className="header">{this.props.header}</div>
						<p>{this.props.message}</p>
					</div>
				</div>
			</div>
		);
	}
}

export class Prompt extends Component {
	_id = UniqueID();

	static defaultProps = {
		title: null,
		message: null,
		ok: null,
		cancel: null,
		icon: "grey help circle"
	}

	constructor(props, context) {
		super(props, context);

		this.show = this.show.bind(this);
	}

	componentDidMount() {
		$('#' + this._id).modal({
			onApprove: function() {
				this.state.result(true);
			}.bind(this),
			onDeny: function() {
				this.state.result(false);
			}.bind(this)
		});
	}

	show(result) {
		this.setState({result: result});

		$('#' + this._id).modal('show');
	}

	render() {
		var title = this.props.title || t('common.question');
		var message = this.props.message || t('common.areYouSure');
		var ok = this.props.ok || t('common.ok');
		var cancel = this.props.cancel || t('common.cancel');

		return (
			<div id={this._id} className="ui small modal">
				<div className="header">
					{title}
				</div>
				<div className="image content">
					<div className="image">
						<i className={this.props.icon + " icon"}></i>
					</div>
					<div className="description">
						{message}
					</div>
				</div>
				<div className="actions">
					<div className="ui cancel button">{cancel}</div>
					<div className="ui blue ok button">{ok}</div>
				</div>
			</div>
		);
	}
}

export class InputPrompt extends Component {
	_id = UniqueID();

	static defaultProps = {
		title: null,
		message: null,
		ok: null,
		cancel: null,
		icon: "grey edit"
	}

	constructor(props, context) {
		super(props, context);

		this.state = {
			value: ""
		};

		this.show = this.show.bind(this);
		this.change = this.change.bind(this);
	}

	componentDidMount() {
		$('#' + this._id).modal({
			onApprove: function() {
				this.state.result(true, this.state.value);
			}.bind(this),
			onDeny: function() {
				this.state.result(false, this.state.value);
			}.bind(this),
		});
	}

	show(value, result) {
		this.setState({value: value, result: result});
		$('#' + this._id).modal('show');
	}

	change(e) {
		switch (e.target.name) {
			case "value": this.setState({value: e.target.value}); break;
		}
	}

	render() {
		var title = this.props.title || t('common.prompt');
		var message = this.props.message || t('common.provideValue');
		var ok = this.props.ok || t('common.ok');
		var cancel = this.props.cancel || t('common.cancel');

		return (
			<div id={this._id} className="ui small modal">
				<div className="header">
					{title}
				</div>
				<div className="image content">
					<div className="image">
						<i className={this.props.icon + " icon"}></i>
					</div>
					<div className="description">
						<form className="ui form" onSubmit={function(e) {e.preventDefault();}}>
							<div className="field">
								<label>{message}</label>
								<input name="value" type="text" onChange={this.change} value={this.state.value} />
							</div>
						</form>
					</div>
				</div>
				<div className="actions">
					<div className="ui cancel button">{cancel}</div>
					<div className="ui blue ok button">{ok}</div>
				</div>
			</div>
		);
	}
}

export class ListPrompt extends Component {
	_id = UniqueID();

	static defaultProps = {
		title: null,
		message: null,
		defaultText: null,
		ok: null,
		cancel: null,
		icon: "grey list",
		items: [],
		value: null,
		allowNew: false,
		approve: function() { },
		deny: function() { }
	}

	constructor(props, context) {
		super(props, context);

		this.state = {
			value: props.value
		}

		this.show = this.show.bind(this);
	}

	componentDidMount() {
		$('#' + this._id).modal({
			onApprove: function() {
				this.state.approve(true, this.state.value);
			}.bind(this),
			onDeny: function() {
				this.state.approve(false, this.state.value);
			}.bind(this)
		});
	}

	show(approve) {
		this.setState({value: this.props.value, approve: approve});
		var dropdown = $('#' + this._id + ' .dropdown');

		dropdown.dropdown({
			action: 'activate',
			allowAdditions: this.props.allowNew,
			onChange: function(value, text, selectedItem) {
				this.setState({value: value});
			}.bind(this)
		});

		dropdown.dropdown('clear');

		$('#' + this._id).modal('show');
	}

	render() {
		var title = this.props.title || t('common.prompt');
		var message = this.props.message || t('common.selectOption');
		var defaultText = this.props.defaultText || t('common.selectOption');
		var ok = this.props.ok || t('common.ok');
		var cancel = this.props.cancel || t('common.cancel');

		return (
			<div id={this._id} className="ui small modal">
				<div className="header">
					{title}
				</div>
				<div className="image content">
					<div className="image">
						<i className={this.props.icon + " icon"}></i>
					</div>
					<div className="description">
						<div>{message}</div>
						<div className="ui basic segment">
							<div className="ui fluid search selection dropdown">
								<i className="dropdown icon"></i>
								<div className="default text">{defaultText}</div>
								<div className="menu">
									{this.props.items}
								</div>
							</div>
						</div>
					</div>
				</div>
				<div className="actions">
					<div className="ui cancel button">{cancel}</div>
					<div className="ui blue ok button">{ok}</div>
				</div>
			</div>
		);
	}
}

export class ImageViewer extends Component {
	_id = UniqueID();

	static defaultProps = {
		title: null,
		ok: null
	}

	constructor(props, context) {
		super(props, context);

		this.state = {
			iamge: ""
		};

		this._eventSub = {
			subscriber: this,
			event: ["showImage"]
		};
		props.events.subscribe(this._eventSub);

		this.show = this.show.bind(this);
	}

	componentWillUnmount() {
		if (this._eventSub && this.props && this.props.events && typeof this.props.events.unsubscribe == 'function') {
			this.props.events.unsubscribe(this._eventSub);
		}
		this._eventSub = null;
	}

	receive(event) {
		if (event.event === "showImage") {
			this.setState({image: event.data});
			this.show();
		}
	}

	componentDidMount() {
		$('#' + this._id).modal();
	}

	show() {
		$('#' + this._id).modal('show');
	}

	render() {
		var center = {
			textAlign: "center",
			maxHeight: "700px"
		};
		return (
			<div id={this._id} className="ui basic modal">
				<div className="header">
					{this.props.title || t('imageViewer.title')}
				</div>
				<div className="content" style={center}>
					<img src={this.state.image} style={center}/>
				</div>
				<div className="actions">
					<div className="ui basic inverted ok button">{this.props.ok || t('common.ok')}</div>
				</div>
			</div>
		);
	}
}
